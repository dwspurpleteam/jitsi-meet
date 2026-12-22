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
    room._meeting_plugins_members = room._meeting_plugins_members or {};
    room._meeting_plugins_members[event.occupant.nick] = uuid();
    room._meeting_plugins_join_times = room._meeting_plugins_join_times or {};
    room._meeting_plugins_join_times[event.occupant.nick] = os.time() * 1000;
end);
module:hook("muc-occupant-left", function(event)
    if event.room._meeting_plugins_join_times then
        event.room._meeting_plugins_join_times[event.occupant.nick] = nil;
        event.room._meeting_plugins_members[event.occupant.nick] = nil;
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

-- cjson decodes JSON null as a truthy userdata. Pending and failed activations
-- can have only the requested version and registry populated.
local function selection(binding, field, fallback)
    local value = binding[field];
    if value == nil or value == json.null then return binding[fallback]; end
    return value;
end

local function refresh(state, entry)
    if not entry.activationId then return nil; end
    local response = request(manager, "/v1/activations/" .. entry.activationId);
    if not response or response.activationId ~= entry.activationId or response.callId ~= state.call
        or response.pluginId ~= entry.pluginId
        or selection(response, "pluginVersion", "requestedVersion") ~= entry.pluginVersion
        or selection(response, "registryId", "requestedRegistryId") ~= entry.registryId
        or type(response.state) ~= "string" then return nil; end
    entry.state = response.state;
    entry.failureCode = response.failureCode;
    return {
        activationId = entry.activationId, pluginId = entry.pluginId, pluginVersion = entry.pluginVersion,
        state = entry.state, failureCode = entry.failureCode, ui = entry.ui
    };
end

-- Credentials and destinations come from the MUC configuration, never the manifest.
local secure = module:get_option("meeting_plugins_secure", {});
local hashes = require "util.hashes";
local random = require "util.random";
local base64 = require "util.encodings".base64;
local grants = require "util.cache".new(10000);
local wire = require "util.json";
local array = require "util.array";
local util = module:require "util";
local credentials = {};
for plugin, config in pairs(secure) do
    assert(identifier(plugin) and type(config.credential) == "string" and #config.credential >= 32
        and not credentials[config.credential], "Invalid or duplicate plugin credential");
    assert(config.url:match("^https://[^@?#%s]+$") and config.api_base_url:match("^https://[^@?#%s]+$")
        and config.api_base_url:sub(-1) ~= "/", "Invalid secure plugin destination");
    credentials[config.credential] = plugin;
end

local function timestamp(seconds)
    return os.date("!%Y-%m-%dT%H:%M:%SZ", seconds or os.time());
end

local function nonempty(value)
    if type(value) == "string" and value:find("%S") then return value; end
end

local function member_facts(plugin, call, actor)
    local session = prosody.full_sessions[actor.jid];
    local profile = session and session.auth_token and session.jitsi_meet_context_user;
    local account = profile and nonempty(profile.id);
    local endpoint = jid.resource(actor.nick);
    local kind = account and "account" or "session";
    local subject = table.concat({plugin, call, kind, account or endpoint}, "\0");
    return {
        session = { id = endpoint },
        subjectId = hashes.hmac_sha256(secure[plugin].credential, subject, true),
        identity = { kind = kind, identified = not not account },
        platformRole = actor.role == "moderator" and "moderator" or "speaker",
        platformPermissions = { meetingJoin = true }
    };
end

local function issue(room, caller, state, activation, context)
    local entry;
    for plugin, item in pairs(state.entries) do
        if secure[plugin] and item.activationId == activation then entry = item; break; end
    end
    if not entry or not entry.ui or not entry.ui.secureLaunch then return nil, "forbidden"; end
    local original = current_occupant(room, caller, state);
    local membership = original and room._meeting_plugins_members and room._meeting_plugins_members[original.nick];
    if not membership then return nil, "forbidden"; end
    local view = refresh(state, entry);
    if not view then return nil, "service-unavailable"; end
    local actor = current_occupant(room, caller, state);
    if view.state ~= "ACTIVE" or not actor or actor.jid ~= caller or state.entries[entry.pluginId] ~= entry
        or room._meeting_plugins_members[actor.nick] ~= membership or jid.resource(actor.nick) ~= context.session.id then return nil, "forbidden"; end
    local facts = member_facts(entry.pluginId, state.call, actor);
    local token = base64.encode(random.bytes(32)):gsub("%+", "-"):gsub("/", "_"):gsub("=", "");
    local expires = os.time() + 300;
    grants:set(hashes.sha256(token), {
        entry = entry, caller = caller, subject = facts.subjectId, expires = expires,
        membership = membership, endpoint = facts.session.id
    });
    for key, value in pairs(facts) do context[key] = value; end
    context.schemaVersion, context.pluginId, context.activationId = 2, entry.pluginId, activation;
    context.runtimeCallId, context.roomId = state.call, jid.node(room.jid);
    context.apiBaseUrl = secure[entry.pluginId].api_base_url;
    context.accessToken, context.expiresAt = token, timestamp(expires);
    return context;
end

local function response(code, body)
    return { status_code = code, headers = { content_type = "application/json", cache_control = "no-store" },
        body = wire.encode(body or { status = code }) };
end

local function service(event)
    local req = event.request;
    local plugin;
    for credential, id in pairs(credentials) do
        if hashes.equals(req.headers.authorization or "", "Bearer " .. credential) then plugin = id; break; end
    end
    if not plugin then return response(401); end
    local activation, op = req.path:match("^/internal%-api/v1/plugin%-services/activations/([%x%-]+)/([%a/]+)$");
    if not activation or #activation ~= 36 or req.url.query then return response(422); end
    local grant;
    if op == "grants/verify" and req.method == "POST" then
        local input = req.body and #req.body <= 512 and json.decode(req.body);
        if type(input) ~= "table" or type(input.accessToken) ~= "string" or #input.accessToken ~= 43
            or next(input) ~= "accessToken" or next(input, "accessToken") then return response(422); end
        grant = grants:get(hashes.sha256(input.accessToken));
        if not grant or grant.entry.activationId ~= activation or grant.entry.pluginId ~= plugin
            or grant.expires <= os.time() then return response(401); end
    elseif req.method ~= "GET" or (op ~= "roster" and op ~= "lifecycle") or (req.body or "") ~= "" then
        return response(422);
    end

    local binding = request(manager, "/v1/activations/" .. activation);
    if not binding then return response(503); end
    if binding.pluginId ~= plugin or binding.activationId ~= activation or not identifier(binding.callId)
        or selection(binding, "registryId", "requestedRegistryId") ~= registry_id then return response(404); end
    local room;
    for candidate in muc.each_room() do
        if candidate._data.meetingId == binding.callId then room = candidate; break; end
    end
    local result = { schemaVersion = 2, pluginId = plugin, activationId = activation,
        runtimeCallId = binding.callId, roomId = room and jid.node(room.jid) or wire.null };
    if op == "lifecycle" and (binding.state == "ACTIVE" or binding.state == "STOPPED") then
        result.state = room and "ACTIVE" or "ENDED";
        result.observedAt, result.endedAt = timestamp(), wire.null;
        return response(200, result);
    end
    local state = room and room_state(room);
    local entry = state and state.entries[plugin];
    if binding.state ~= "ACTIVE" or not entry or entry.activationId ~= activation
        or selection(binding, "pluginVersion", "requestedVersion") ~= entry.pluginVersion then return response(403); end
    if grant then
        local actor = current_occupant(room, grant.caller, state);
        if not actor or grant.entry ~= entry or actor.jid ~= grant.caller or grant.expires <= os.time()
            or room._meeting_plugins_members[actor.nick] ~= grant.membership then return response(401); end
        local facts = member_facts(plugin, state.call, actor);
        if grant.subject ~= facts.subjectId or grant.endpoint ~= facts.session.id then return response(401); end
        for key, value in pairs(facts) do result[key] = value; end
        result.audience, result.scopes = secure[plugin].api_base_url, { "plugin.api" };
        result.checkedAt, result.expiresAt = timestamp(), timestamp(grant.expires);
    else
        state.version = (state.version or 0) + 1;
        result.version, result.capturedAt, result.members = state.version, timestamp(), array();
        for nick, actor in room:each_occupant() do
            if not util.is_focus(nick) then
                table.insert(result.members, member_facts(plugin, state.call, actor));
            end
        end
        result.observedAt = timestamp();
    end
    return response(200, result);
end

if next(secure) then
    assert(manager, "Secure plugins require Plugin Manager");
    module:depends("http");
    local function route(event)
        return util.async_handler_wrapper(event, service);
    end
    module:provides("http", { default_path = "/internal-api/v1/plugin-services/activations",
        route = { ["POST /*"] = route, ["GET /*"] = route } });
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
    if secure[plugin] then
        if not ui or ui.url ~= secure[plugin].url then return nil, "forbidden"; end
        ui.secureLaunch = true;
    end
    return {
        pluginId = plugin, pluginVersion = version, registryId = configuration.registryId, ui = ui,
        registration = {
            pluginId = plugin, pluginVersion = version, pluginRegistryId = configuration.registryId,
            callId = state.call, requestedBy = jid.resource(occupant.nick), idempotencyKey = uuid(),
            initialContext = {
                callId = state.call, roomName = jid.node(room.jid), participantCount = #participants, participants = participants,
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
        local profile = session and session.auth_token and session.jitsi_meet_context_user;
        local user_id = profile and nonempty(profile.id);
        local id = jid.resource(actor.nick);
        local name = presence and presence:get_child_text("nick", "http://jabber.org/protocol/nick");
        local context = { call = { id = state.call, name = jid.node(room.jid) },
            session = { id = id }, user = { id = user_id or id,
                displayName = nonempty(name) or profile and nonempty(profile.name) or id,
                photoUrl = profile and nonempty(profile.avatar) or nil, isGuest = not user_id } };
        if input.activationId ~= nil then
            return issue(room, caller, state, input.activationId, context);
        end
        return context;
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
