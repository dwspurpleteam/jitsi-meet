-- Load on the main conference MUC. URLs are internal service addresses.
local registry = module:get_option_string("meeting_plugins_registry_url");
local manager = module:get_option_string("meeting_plugins_manager_url");
local registry_id = module:get_option_string("meeting_plugins_registry_id", "local");
if not registry then return; end
registry = registry:gsub("/+$", "");
if manager then manager = manager:gsub("/+$", ""); end

local async = require "util.async";
local http = require "net.http";
local http_util = require "util.http";
local jid = require "util.jid";
local json = require "cjson.safe";
local st = require "util.stanza";
local uuid = require "util.uuid".generate;
local muc = module:depends("muc");

local namespace = "urn:jitsi:meeting-plugins:1";
local in_flight = {};
module:hook("muc-occupant-joined", function(event)
    local room = event.room;
    room._meeting_plugins_join_times = room._meeting_plugins_join_times or {};
    room._meeting_plugins_join_times[event.occupant.nick] = os.time() * 1000;
end);
module:hook("muc-occupant-left", function(event)
    if event.room._meeting_plugins_join_times then
        event.room._meeting_plugins_join_times[event.occupant.nick] = nil;
    end
end);
local function request(base, path, body)
    local wait, done = async.waiter();
    local status, data;
    local timer = module:add_timer(5, function() status = 0; done(); end);
    http.request(base .. path, {
        method = body and "POST" or "GET",
        body = body and json.encode(body),
        headers = { ["Content-Type"] = "application/json", Accept = "application/json" }
    }, function(content, code)
        if status ~= nil then return; end
        timer:stop();
        status = code or 0;
        if type(content) == "string" and #content <= 131072 then data = json.decode(content); end
        done();
    end);
    wait();
    if status < 200 or status >= 300 or type(data) ~= "table" then return nil; end
    return data;
end

local function identifier(value)
    return type(value) == "string" and #value > 0 and #value <= 128 and value ~= "." and value ~= ".."
        and value:match("^[%w_@.+-]+$");
end

local function room_state(room)
    local call = room._data.meetingId;
    if not room._meeting_plugins or room._meeting_plugins.call ~= call then
        room._meeting_plugins = { call = call, entries = {}, order = {} };
    end
    return room._meeting_plugins;
end

local function current_occupant(room, caller, state)
    if room._data.meetingId ~= state.call or muc.get_room_from_jid(room.jid) ~= room then return nil; end
    return room:get_occupant_by_real_jid(caller);
end

local function refresh(state, entry)
    if not entry.activationId then return nil; end
    local response = request(manager, "/v1/activations/" .. entry.activationId);
    if not response or response.activationId ~= entry.activationId or response.callId ~= state.call
        or response.pluginId ~= entry.pluginId
        or (response.pluginVersion or response.requestedVersion) ~= entry.pluginVersion
        or (response.registryId or response.requestedRegistryId) ~= entry.registryId
        or type(response.state) ~= "string" then return nil; end
    entry.state = response.state;
    entry.failureCode = response.failureCode;
    return {
        activationId = entry.activationId, pluginId = entry.pluginId, pluginVersion = entry.pluginVersion,
        state = entry.state, failureCode = entry.failureCode, ui = entry.ui
    };
end

local function list_activations(room, caller, state)
    local occupant = current_occupant(room, caller, state);
    if not occupant then return nil, "forbidden"; end
    if not manager then return { canActivate = false, activations = {} }; end
    local now = os.time();
    if not state.refreshing and (not state.snapshot or now - state.refreshed >= 4) then
        state.refreshing = true;
        local views = {};
        local error;
        for _, plugin in ipairs(state.order) do
            local item = state.entries[plugin];
            if item and item.activationId then
                local view = refresh(state, item);
                if not view then error = true; break; end
                views[#views + 1] = view;
            end
        end
        state.refreshing = false;
        if error then return nil, "service-unavailable"; end
        state.snapshot, state.refreshed = views, os.time();
    end
    return { canActivate = occupant.role == "moderator", activations = state.snapshot or {} };
end

local function prepare(room, caller, state, plugin, version)
    local path = "/v1/plugins/" .. http_util.urlencode(plugin) .. "/versions/" .. http_util.urlencode(version);
    local configuration = request(manager, path .. "/configuration?pluginRegistryId=" .. http_util.urlencode(registry_id));
    if not configuration or configuration.pluginId ~= plugin or configuration.pluginVersion ~= version
        or configuration.registryId ~= registry_id or type(configuration.manifest) ~= "table" then
        return nil, "service-unavailable";
    end
    local occupant = current_occupant(room, caller, state);
    if not occupant or occupant.role ~= "moderator" then return nil, "forbidden"; end
    local participants = {};
    for nick, member in room:each_occupant() do
        local id = jid.resource(nick);
        if id ~= "focus" then
            participants[#participants + 1] = {
                participantIdentity = id,
                joinDate = room._meeting_plugins_join_times and room._meeting_plugins_join_times[nick],
                role = member.role == "moderator" and "moderator" or "speaker"
            };
        end
    end
    local frontend = configuration.manifest.frontend;
    local ui = type(frontend) == "table" and type(frontend["url-web"]) == "string"
        and { title = configuration.manifest.name or plugin, url = frontend["url-web"] } or nil;
    return {
        pluginId = plugin, pluginVersion = version, registryId = configuration.registryId, ui = ui,
        registration = {
            pluginId = plugin, pluginVersion = version, pluginRegistryId = configuration.registryId,
            callId = state.call, requestedBy = jid.resource(occupant.nick), idempotencyKey = uuid(),
            initialContext = {
                callId = state.call, participantCount = #participants, participants = participants,
                snapshot = { capturedAt = os.date("!%Y-%m-%dT%H:%M:%SZ"), source = "call-backend",
                    consistency = "partial" }
            }
        }
    };
end

local function mutate(room, caller, state, input)
    if not manager then return nil, "service-unavailable"; end
    local occupant = current_occupant(room, caller, state);
    if not occupant or occupant.role ~= "moderator" then return nil, "forbidden"; end
    local plugin = input.pluginId;
    local entry = state.entries[plugin];
    if input.op == "deactivate" then
        if not entry or not entry.activationId or input.activationId ~= entry.activationId then
            return nil, "item-not-found";
        end
        local result = request(manager, "/v1/activations/" .. entry.activationId .. "/deactivate",
            { requestedBy = jid.resource(occupant.nick) });
        state.snapshot = nil;
        if not result then return nil, "service-unavailable"; end
        return refresh(state, entry);
    end
    if entry and entry.activationId then
        local view = refresh(state, entry);
        if not view then return nil, "service-unavailable"; end
        if view.state ~= "FAILED" and view.state ~= "STOPPED" then return view; end
    elseif entry and entry.pluginVersion ~= input.version then
        return nil, "conflict";
    end
    if not entry or entry.activationId then
        local reason;
        local next_entry;
        next_entry, reason = prepare(room, caller, state, plugin, input.version);
        if not next_entry then return nil, reason; end
        if not entry then state.order[#state.order + 1] = plugin; end
        state.entries[plugin] = next_entry;
        entry = next_entry;
    end
    local actor = current_occupant(room, caller, state);
    if not actor or actor.role ~= "moderator" then return nil, "forbidden"; end
    local result = request(manager, "/v1/activations", entry.registration);
    if not result or not identifier(result.activationId) then return nil, "service-unavailable"; end
    entry.activationId = result.activationId;
    state.snapshot = nil;
    return refresh(state, entry);
end

local function handle(room, caller, state, input)
    if not current_occupant(room, caller, state) then return nil, "forbidden"; end
    if input.op == "context" then
        local actor = current_occupant(room, caller, state);
        local presence = actor:get_presence(caller);
        local session = prosody.full_sessions[caller];
        local profile = session and session.jitsi_meet_context_user;
        local id = jid.resource(actor.nick);
        local name = presence and presence:get_child_text("nick", "http://jabber.org/protocol/nick");
        return { call = { id = state.call, name = jid.node(room.jid) },
            session = { id = id }, user = { id = profile and profile.id or id,
                displayName = name or profile and profile.name or id,
                photoUrl = profile and profile.avatar or nil, isGuest = not (profile and profile.id) } };
    elseif input.op == "activations" then
        return list_activations(room, caller, state);
    elseif input.op == "catalog" or input.op == "versions" or input.op == "manifest" then
        local page = input.page or 1;
        if type(page) ~= "number" or page % 1 ~= 0 or page < 1 or page > 10000 then return nil, "bad-request"; end
        local path = "/v1/plugins";
        if input.op ~= "catalog" then
            if not identifier(input.pluginId) then return nil, "bad-request"; end
            path = path .. "/" .. http_util.urlencode(input.pluginId) .. "/versions";
        end
        if input.op == "manifest" then
            if not identifier(input.version) then return nil, "bad-request"; end
            return request(registry, path .. "/" .. http_util.urlencode(input.version) .. "/manifest");
        end
        return request(registry, path .. ("?limit=20&page=%d"):format(page));
    end
    if input.op ~= "activate" and input.op ~= "deactivate" or not identifier(input.pluginId)
        or input.op == "activate" and not identifier(input.version) then return nil, "bad-request"; end
    if state.changing then return nil, "conflict"; end
    state.changing = true;
    local ok, result, reason = pcall(mutate, room, caller, state, input);
    state.changing = false;
    if not ok then
        module:log("error", "Plugin operation failed: %s", result);
        return nil, "internal-server-error";
    end
    return result, reason;
end

local function on_query(event)
    local stanza, origin = event.stanza, event.origin;
    local room = muc.get_room_from_jid(jid.bare(stanza.attr.to));
    local caller = stanza.attr.from;
    if not room or not room._data.meetingId or not caller or not room:get_occupant_by_real_jid(caller) then
        origin.send(st.error_reply(stanza, "auth", "forbidden"));
        return true;
    end
    local encoded = stanza:get_child_text("query", namespace) or "";
    local input = #encoded <= 2048 and json.decode(encoded);
    if type(input) ~= "table" or type(input.op) ~= "string" then
        origin.send(st.error_reply(stanza, "modify", "bad-request"));
        return true;
    end
    if (input.op == "activate" or input.op == "deactivate") ~= (stanza.attr.type == "set") then
        origin.send(st.error_reply(stanza, "modify", "bad-request"));
        return true;
    end
    local state = room_state(room);
    if (in_flight[caller] or 0) >= 4 then
        origin.send(st.error_reply(stanza, "wait", "resource-constraint"));
        return true;
    end
    in_flight[caller] = (in_flight[caller] or 0) + 1;
    async.runner(function()
        local ok, result, reason = pcall(handle, room, caller, state, input);
        local outstanding = in_flight[caller] - 1;
        in_flight[caller] = outstanding > 0 and outstanding or nil;
        if not ok then
            module:log("error", "Plugin request failed: %s", result);
            reason, result = "internal-server-error", nil;
        end
        if not current_occupant(room, caller, state) then reason, result = "forbidden", nil; end
        if result then
            origin.send(st.reply(stanza):tag("query", { xmlns = namespace }):text(json.encode(result)));
        else
            origin.send(st.error_reply(stanza, reason == "forbidden" and "auth" or "cancel",
                reason or "service-unavailable"));
        end
    end):run(true);
    return true;
end

module:hook("iq-get/bare/" .. namespace .. ":query", on_query);
module:hook("iq-set/bare/" .. namespace .. ":query", on_query);
