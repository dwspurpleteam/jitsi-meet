-- Run from the checkout with Lua, Prosody's util modules and lua-cjson.
local json = require "cjson.safe";
local st = require "util.stanza";
local id = "33e326f3-908e-477f-a719-db9ee2dd0065";
local credential = string.rep("a", 48);
local url = "https://meet.example/apps/quiz/";
local config = {
    meeting_plugins_registry_url = "http://registry", meeting_plugins_manager_url = "http://manager",
    meeting_plugins_secure = { quiz = { url = url, api_base_url = url .. "api/v1", credential = credential } }
};
local room = { jid = "demo@muc.example", _data = { meetingId = "call-1" } };
local member = { jid = "alice@example/web", nick = room.jid .. "/endpoint", role = "moderator" };
local members = { [member.nick] = member };
local rooms = { room };
function member:get_presence() return st.presence(); end
function room:each_occupant() return pairs(members); end
function room:get_occupant_by_real_jid(caller) return caller == member.jid and members[member.nick]; end
local muc = {
    get_room_from_jid = function() return rooms[1]; end,
    each_room = function() return coroutine.wrap(function() for _, r in ipairs(rooms) do coroutine.yield(r); end end); end
};
local hooks, routes = {};
local util = { is_focus = function() return false; end, async_handler_wrapper = function(event, fn) return fn(event); end };
module = {
    require = function() return util; end,
    get_option = function(_, key) return config[key]; end,
    get_option_string = function(_, key, default) return config[key] or default; end,
    hook = function(_, key, fn) hooks[key] = fn; end,
    depends = function() return muc; end,
    provides = function(_, _, app) routes = app.route; end,
    add_timer = function() return { stop = function() end }; end,
    log = function(_, _, _, msg) error(msg); end
};
prosody = { full_sessions = { [member.jid] = { auth_token = "verified", jitsi_meet_context_user = { id = "alice" } } } };
local binding = { pluginId = "quiz", pluginVersion = "1.0.0", registryId = "local", callId = "call-1",
    activationId = id, state = "ACTIVE", manifest = { frontend = { ["url-web"] = url } } };
package.loaded["net.http"] = { request = function(_, _, done) done(json.encode(binding), 200); end };
package.loaded["util.async"] = {
    runner = function(fn) return { run = fn }; end,
    waiter = function() return function() end, function() end; end
};
dofile("resources/prosody-plugins/mod_meeting_plugins.lua");
local function iq(input)
    local kind = input.op == "activate" and "set" or "get";
    local ns = "urn:jitsi:meeting-plugins:1";
    local stanza = st.iq({ type = kind, from = member.jid, to = room.jid, id = "iq1" })
        :tag("query", { xmlns = ns }):text(json.encode(input)):up();
    local reply;
    hooks["iq-" .. kind .. "/bare/" .. ns .. ":query"]({
        stanza = stanza, origin = { send = function(result) reply = result; end }
    });
    if reply.attr.type == "error" then return nil; end
    return json.decode(reply:get_child_text("query", ns));
end
local function service(op, status, token, key)
    local method = token and "POST" or "GET";
    local result = routes[method .. " /*"]({ request = {
        method = method, path = "/internal-api/v1/plugin-services/activations/" .. id .. "/" .. op,
        headers = { authorization = "Bearer " .. (key or credential) }, url = {},
        body = token and json.encode({ accessToken = token })
    } });
    assert(result.status_code == status, op .. " returned " .. result.status_code);
    assert(result.headers.cache_control == "no-store");
    return json.decode(result.body);
end
local joined = { room = room, occupant = member };
hooks["muc-occupant-joined"](joined);
local activate = { op = "activate", pluginId = "quiz", version = "1.0.0" };
binding.manifest.frontend["url-web"] = url .. "other";
assert(not iq(activate));
binding.manifest.frontend["url-web"] = url;
assert(iq(activate).ui.secureLaunch);
assert(not iq({ op = "context" }).accessToken);
local context = iq({ op = "context", activationId = id });
assert(context.identity.identified and context.platformRole == "moderator" and #context.accessToken == 43);
local token = context.accessToken;
local verify = "grants/verify";
service(verify, 401, token, "wrong");
member.role = "participant";
local facts = service(verify, 200, token);
assert(facts.platformRole == "speaker" and facts.audience == context.apiBaseUrl);
local roster = service("roster", 200);
assert(roster.members[1].subjectId == facts.subjectId and service("roster", 200).version > roster.version);
binding.state = "STOPPED";
service(verify, 403, token);
assert(service("lifecycle", 200).state == "ACTIVE");
binding.state = "ACTIVE";
hooks["muc-occupant-left"](joined);
hooks["muc-occupant-joined"](joined);
service(verify, 401, token);
members[member.nick] = nil;
service(verify, 401, token);
rooms[1] = nil;
assert(service("lifecycle", 200).state == "ENDED");
print("Meeting plugin contract OK");
