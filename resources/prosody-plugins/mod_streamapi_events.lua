-- Enable on the conference MUC component alongside muc_meeting_id.
local http = require "net.http";
local hashes = require "util.hashes";
local json = require "cjson.safe";
local uuid = require "util.uuid".generate;
local jid = require "util.jid";
local util = module:require "util";
local async = require "util.async";
local st = require "util.stanza";
local muc = module:depends("muc");
local focus_url = module:get_option_string("streamapi_focus_url");
local focus_jid = module:get_option_string("streamapi_focus_jid");
if focus_url then assert(focus_jid, "streamapi_focus_jid is required when controlling participant permissions"); end

local url = assert(module:get_option_string("streamapi_webhook_url"));
local secret = assert(module:get_option_string("streamapi_secret"));
assert(#secret > 0);
local pending = 0;
local limit = module:get_option_number("streamapi_pending_limit", 256);

local function publish(room, kind, participant, track)
    if not room._data.meetingId or util.is_healthcheck_room(room.jid) then return; end
    if pending >= limit then
        module:log("warn", "Webhook queue full, dropping %s", kind);
        return;
    end
    local body = json.encode({
        ID = uuid(), Type = kind, CallID = room._data.meetingId, Room = jid.node(room.jid),
        Participant = participant, Track = track, OccurredAt = os.date("!%Y-%m-%dT%H:%M:%SZ")
    });
    local headers = { ["Content-Type"] = "application/json",
        ["X-Streamapi-Signature"] = hashes.hmac_sha256(secret, body, true) };
    pending = pending + 1;
    local function send(attempt)
        http.request(url, { method = "POST", body = body, headers = headers }, function(_, status)
            status = status or 0;
            if status == 204 then pending = pending - 1; return; end
            if attempt < 4 and (status == 0 or status >= 500) then
                module:add_timer(2 ^ attempt, function() send(attempt + 1); end);
            else
                pending = pending - 1;
                module:log("warn", "Webhook %s failed (%s)", kind, tostring(status));
            end
        end);
    end
    send(1);
end

local function sources(event)
    local room, occupant = event.room, event.occupant;
    if util.is_focus(occupant.nick) then return; end
    local presence = occupant:get_presence();
    local data = presence and presence:get_child_text("SourceInfo");
    local current = data and json.decode(data);
    if type(current) ~= "table" then return; end
    local id = jid.resource(occupant.nick);
    room._streamapi_sources = room._streamapi_sources or {};
    local last = room._streamapi_sources[id] or {};
    local next_sources = {};
    for name in pairs(current) do
        if type(name) == "string" and name:sub(1, #id + 1) == id .. "-" then
            next_sources[name] = true;
            if not last[name] then publish(room, "track.published", id, name); end
        end
    end
    for name in pairs(last) do
        if not next_sources[name] then publish(room, "track.unpublished", id, name); end
    end
    room._streamapi_sources[id] = next_sources;
end

-- XEP-0198 events belong to the client VirtualHost, not the MUC component.
local watched = {};
local function watch_session(occupant)
    local host = prosody.hosts[jid.host(occupant.jid)];
    if not host or watched[host] then return; end
    watched[host] = true;
    local function connection(session, kind)
        if not session or not session.full_jid then return; end
        for room in muc.each_room() do
            local member = room:get_occupant_by_real_jid(session.full_jid);
            if member and not util.is_focus(member.nick) then
                publish(room, kind, jid.resource(member.nick));
            end
        end
    end
    module:hook_object_event(host.events, "smacks-hibernation-start", function(event)
        connection(event.origin, "participant.reconnecting");
    end);
    module:hook_object_event(host.events, "smacks-hibernation-end", function(event)
        connection(event.resumed, "participant.reconnected");
    end);
end

module:hook("muc-room-created", function(e) publish(e.room, "call.started"); end, -10);
module:hook("muc-room-destroyed", function(e) publish(e.room, "call.ended"); end);
module:hook("muc-occupant-joined", function(e)
    if not util.is_focus(e.occupant.nick) then
        watch_session(e.occupant);
        publish(e.room, "participant.joined", jid.resource(e.occupant.nick)); sources(e);
    end
end);
module:hook("muc-broadcast-presence", function(e)
    if e.occupant.role and e.occupant.role ~= "none" then
        sources(e);
    elseif e.x and not util.is_focus(e.occupant.nick) then
        for status in e.x:childtags("status") do
            if status.attr.code == "307" or status.attr.code == "301" then
                publish(e.room, "participant.kicked", jid.resource(e.occupant.nick));
                break;
            end
        end
    end
end, -10);
module:hook("muc-occupant-left", function(e)
    if util.is_focus(e.occupant.nick) then return; end
    local id = jid.resource(e.occupant.nick);
    local known = e.room._streamapi_sources or {};
    for name in pairs(known[id] or {}) do publish(e.room, "track.unpublished", id, name); end
    known[id] = nil;
    publish(e.room, "participant.left", id);
end);

-- Permissions belong to the current occupant of this room. Keep platform
-- signalling from that occupant available even when app data is disabled.
local permission_bits = { canPublish = 1, canSubscribe = 2, canPublishData = 4, canUpdateMetadata = 8 };
local function has(mask, bit)
    return math.floor(mask / bit) % 2 == 1;
end

local function from_occupant(event)
    local stanza = event.stanza;
    local room = muc.get_room_from_jid(jid.bare(stanza.attr.to));
    local occupant = room and room:get_occupant_by_real_jid(stanza.attr.from);
    local state = occupant and room._streamapi_permissions and room._streamapi_permissions[occupant.nick];
    return room, occupant, state;
end

local function deny(event)
    event.origin.send(st.error_reply(event.stanza, "auth", "forbidden"));
    return true;
end

if focus_url then
    -- A conference with enforceable permissions always uses the bridge.
    -- Reject endpoint-to-endpoint Jingle on the MUC before candidate exchange.
    module:hook("iq/full", function(event)
        local stanza = event.stanza;
        if stanza.attr.type ~= "set" or not stanza:get_child("jingle", "urn:xmpp:jingle:1") then return; end
        local room, occupant = from_occupant(event);
        if room and occupant then
            local recipient = room:get_occupant_by_nick(stanza.attr.to);
            if jid.bare(stanza.attr.from) ~= focus_jid
                and (not recipient or recipient.bare_jid ~= focus_jid) then return deny(event); end
        end
    end, 100);

    local function filter_message(event)
        local _, _, state = from_occupant(event);
        if state and not has(state.effective, permission_bits.canPublishData)
            and event.stanza.attr.type ~= "error" then return deny(event); end
    end
    module:hook("message/bare", filter_message, 100);
    module:hook("message/full", filter_message, 100);

    -- Preserve the previous user-editable fields without breaking media
    -- presence updates. Authenticated identity is managed by other modules.
    local metadata = {
        { "nick", "http://jabber.org/protocol/nick" }, { "avatar-url" }, { "avatar-id" }, { "email" }
    };
    module:hook("muc-occupant-pre-change", function(event)
        local state = event.room._streamapi_permissions and event.room._streamapi_permissions[event.orig_occupant.nick];
        if not state or has(state.effective, permission_bits.canUpdateMetadata) then return; end
        local old = event.orig_occupant:get_presence(event.stanza.attr.from);
        for _, tag in ipairs(metadata) do
            local name, xmlns = tag[1], tag[2];
            event.stanza:remove_children(name, xmlns);
            local previous = old and old:get_child(name, xmlns);
            if previous then event.stanza:add_child(st.clone(previous)); end
        end
    end, 100);

    -- Keep the endpoint ID stable under restrictions on all four rights.
    module:hook("muc-occupant-pre-change", function(event)
        local state = event.room._streamapi_permissions and event.room._streamapi_permissions[event.orig_occupant.nick];
        if state and event.orig_occupant.nick ~= event.dest_occupant.nick then return deny(event); end
    end, 101);
end

local function update_permissions(room, occupant, input)
    if not focus_url then return 501; end
    local patch = input.permissions;
    if #input.participant_ids ~= 1 or type(patch) ~= "table" or next(patch) == nil then return 400; end
    room._streamapi_permissions = room._streamapi_permissions or {};
    local states = room._streamapi_permissions;
    local state = states[occupant.nick] or { desired = 15, effective = 15 };
    if state.pending then return 409; end
    local desired = state.desired;
    for key, value in pairs(patch) do
        local bit = permission_bits[key];
        if not bit or type(value) ~= "boolean" then return 400; end
        if has(desired, bit) ~= value then desired = desired + (value and bit or -bit); end
    end

    -- Apply local denials immediately. Keep them on timeout because the
    -- bridge may already have applied the request. Retry with the same patch.
    for _, bit in pairs(permission_bits) do
        if has(state.effective, bit) and not has(desired, bit) then state.effective = state.effective - bit; end
    end
    local call_id = room._data.meetingId;
    state.pending = true;
    state.desired = desired;
    states[occupant.nick] = state;
    local wait, done = async.waiter();
    local status;
    local timer = module:add_timer(5, function() status = 0; done(); end);
    http.request(focus_url, {
        method = "POST",
        headers = { ["Content-Type"] = "application/json", Authorization = "Bearer " .. secret },
        body = json.encode({ call_id = call_id, endpoint_id = jid.resource(occupant.nick), mask = desired % 8 })
    }, function(_, result)
        if status ~= nil then return; end
        timer:stop();
        status = result or 0;
        done();
    end);
    wait();
    state.pending = false;
    if states[occupant.nick] ~= state or room._data.meetingId ~= call_id then return 404; end
    if status ~= 204 then return 503; end
    state.effective = desired;
    return 204;
end

-- Internal endpoint on the conference MUC HTTP host.
local function action(event)
    local req = event.request;
    if req.headers.authorization ~= "Bearer " .. secret then return 401; end
    local input = json.decode(req.body or "");
    if type(input) ~= "table" or type(input.call_id) ~= "string" or input.call_id == ""
        or type(input.event_name) ~= "string" or type(input.participant_ids) ~= "table"
        or #input.participant_ids == 0 then return 400; end
    for room in muc.each_room() do
        if room._data.meetingId == input.call_id then
            local targets = {};
            for _, id in ipairs(input.participant_ids) do
                if type(id) ~= "string" then return 400; end
                local nick = room.jid .. "/" .. id;
                local occupant = room:get_occupant_by_nick(nick);
                if not occupant or util.is_focus(nick) then return 404; end
                table.insert(targets, occupant);
            end
            if input.event_name == "participant.remove" then
                if room:set_role(true, targets[1].nick, nil) then return 204; end
                return 500;
            end
            if input.event_name == "microphone.mute" then
                return { status_code = 200, headers = { content_type = "application/json" },
                    body = json.encode({room = jid.node(room.jid)}) };
            end
            if input.event_name == "participant.permissions.update" then
                return update_permissions(room, targets[1], input);
            end
            local body = json.encode({ type = "plugin.event.v1", activationId = input.activation_id,
                callId = input.call_id, name = input.event_name, data = input.data or "" });
            for _, occupant in ipairs(targets) do
                for real_jid in occupant:each_session() do
                    room:route_stanza(st.message({ from = room.jid, to = real_jid })
                        :tag("json-message", { xmlns = "http://jitsi.org/jitmeet" }):text(body));
                end
            end
            return 204;
        end
    end
    return 404;
end
-- Only StreamAPI can authorize its freshly joined XMPP session. Match the
-- full real JID as well as the nick and current meeting before assigning a role.
local function moderator(event)
    local req = event.request;
    if req.headers.authorization ~= "Bearer " .. secret then return 401; end
    local input = json.decode(req.body or "");
    if type(input) ~= "table" or type(input.call_id) ~= "string"
        or type(input.session_jid) ~= "string" or type(input.nick) ~= "string" then return 400; end
    for room in muc.each_room() do
        if room._data.meetingId == input.call_id then
            local occupant = room:get_occupant_by_real_jid(input.session_jid);
            if not occupant or occupant.nick ~= room.jid .. "/" .. input.nick then return 404; end
            if occupant.role == "moderator" or room:set_role(true, occupant.nick, "moderator") then return 204; end
            return 500;
        end
    end
    return 404;
end
-- Check the meeting before the media client asks Jicofo to allocate a session.
local function room_lookup(event)
    local req = event.request;
    if req.headers.authorization ~= "Bearer " .. secret then return 401; end
    local input = json.decode(req.body or "");
    if type(input) ~= "table" or type(input.room_name) ~= "string"
        or not input.room_name:match("^[a-z0-9][a-z0-9_-]*$") or #input.room_name > 200
        or type(input.call_id) ~= "string" or input.call_id == "" then return 400; end
    local room = muc.get_room_from_jid(input.room_name .. "@" .. module.host);
    if room and room._data.meetingId == input.call_id then return 204; end
    return 404;
end

module:depends("http");
module:provides("http", { default_path = "/streamapi", route = {
    ["POST /actions"] = function(event)
        return util.async_handler_wrapper(event, function(e)
            local result = action(e);
            return type(result) == "number" and { status_code = result } or result;
        end);
    end,
    ["POST /moderator"] = moderator,
    ["POST /room"] = room_lookup
} });
