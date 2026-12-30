local capabilities = require "st.capabilities"
local Driver = require "st.driver"
local cosock = require "cosock"
local socket = require "cosock.socket"
local http = require "cosock.socket.http"
local ltn12 = require "ltn12"
local json = require "st.json"
local log = require "log"

local CAP_MODE = capabilities["yellowdrum27443.ringAlarmMode"]
local CAP_PERSON = capabilities["yellowdrum27443.personDetection"]
local CAP_PKG = capabilities["yellowdrum27443.packageDetection"]
local HTTP_PORT = 5058
local DISCOVER_PORT = 5059
local cached_bridge_ip = nil

local PROFILE_MAP = {
  panel = "ring-panel",
  contact = "ring-contact",
  motion = "ring-motion",
  smoke = "ring-smoke",
  co = "ring-co",
  spotlight = "ring-spotlight-v2",
  doorbell = "ring-doorbell-v3",
  camera = "ring-camera-v2"
}

local function discover_bridge(driver)
  if cached_bridge_ip then return cached_bridge_ip end
  if driver and driver.device_api then
    for _, dev in ipairs(driver:get_devices()) do
      local ov = dev.preferences and dev.preferences.bridgeIpOverride
      if ov and ov:match("^%d+%.%d+%.%d+%.%d+$") then
        cached_bridge_ip = ov
        return ov
      end
    end
  end
  local udp = socket.udp()
  udp:setoption("broadcast", true)
  udp:settimeout(1.2)
  udp:sendto("RING_RELAY_DISCOVER", "255.255.255.255", DISCOVER_PORT)
  local data, ip = udp:receivefrom()
  udp:close()
  if data and data:find("RING_RELAY_HERE", 1, true) and ip then
    cached_bridge_ip = ip
    return ip
  end
  return nil
end

local function http_json(method, url, body_tbl)
  local resp_chunks = {}
  local req_body = body_tbl and json.encode(body_tbl) or nil
  local headers = { ["Accept"] = "application/json" }
  if req_body then
    headers["Content-Type"] = "application/json"
    headers["Content-Length"] = tostring(#req_body)
  end
  local _, code = http.request({
    url = url,
    method = method,
    headers = headers,
    source = req_body and ltn12.source.string(req_body) or nil,
    sink = ltn12.sink.table(resp_chunks)
  })
  if code == 200 then
    local ok, decoded = pcall(json.decode, table.concat(resp_chunks))
    if ok then return decoded end
  end
  return nil
end

local function apply_state(device, item)
  if not item then return end
  local sig = table.concat({
    tostring(item.online),
    tostring(item.battery),
    tostring(item.mode),
    tostring(item.siren),
    tostring(item.contact),
    tostring(item.motion),
    tostring(item.smoke),
    tostring(item.co),
    tostring(item.light),
    tostring(item.person),
    tostring(item.pkg),
    tostring(item.doorbellCount)
  }, "|")
  local target_prof = PROFILE_MAP[item.kind]
  if target_prof and device.profile and device.profile.id ~= target_prof then
    device:try_update_metadata({ profile = target_prof })
  end

  if device:get_field("last_sig") == sig then
    return
  end
  device:set_field("last_sig", sig)
  if item.online == false then
    device:offline()
    return
  else
    device:online()
  end
  if type(item.battery) == "number" and device:supports_capability_by_id("battery") then
    device:emit_event(capabilities.battery.battery(math.max(0, math.min(100, math.floor(item.battery)))))
  end
  if item.kind == "panel" then
    device:emit_event(CAP_MODE.alarmMode(item.mode or "disarmed"))
    device:emit_event(capabilities.alarm.alarm(item.siren == "siren" and "siren" or "off"))
  elseif item.kind == "contact" then
    device:emit_event(capabilities.contactSensor.contact(item.contact == "open" and "open" or "closed"))
  elseif item.kind == "motion" then
    device:emit_event(capabilities.motionSensor.motion(item.motion == "active" and "active" or "inactive"))
  elseif item.kind == "smoke" then
    device:emit_event(capabilities.smokeDetector.smoke(item.smoke == "detected" and "detected" or "clear"))
  elseif item.kind == "co" then
    device:emit_event(capabilities.carbonMonoxideDetector.carbonMonoxide(item.co == "detected" and "detected" or "clear"))
  elseif item.kind == "spotlight" then
    device:emit_event(item.light == "on" and capabilities.switch.switch.on() or capabilities.switch.switch.off())
    device:emit_event(capabilities.motionSensor.motion(item.motion == "active" and "active" or "inactive"))
    device:emit_event(CAP_PERSON.person(item.person == "detected" and "Detected" or "Clear"))
    if device.profile.components.siren then
      device:emit_component_event(device.profile.components.siren,
        item.siren == "siren" and capabilities.switch.switch.on() or capabilities.switch.switch.off())
    end
  elseif item.kind == "doorbell" then
    device:emit_event(capabilities.motionSensor.motion(item.motion == "active" and "active" or "inactive"))
    device:emit_event(CAP_PERSON.person(item.person == "detected" and "Detected" or "Clear"))
    device:emit_event(CAP_PKG.package(item.pkg == "detected" and "Detected" or "Clear"))
    local prev_db = device:get_field("last_db_count")
    if type(item.doorbellCount) == "number" then
      if prev_db ~= nil and item.doorbellCount ~= prev_db and item.doorbellCount > 0 then
        device:emit_event(capabilities.button.button.pushed({ state_change = true }))
      end
      device:set_field("last_db_count", item.doorbellCount)
    end
  elseif item.kind == "camera" then
    device:emit_event(capabilities.motionSensor.motion(item.motion == "active" and "active" or "inactive"))
    device:emit_event(CAP_PERSON.person(item.person == "detected" and "Detected" or "Clear"))
    if device.profile.components.siren then
      device:emit_component_event(device.profile.components.siren,
        item.siren == "siren" and capabilities.switch.switch.on() or capabilities.switch.switch.off())
    end
  end
end

local function sync_all(driver)
  local ip = discover_bridge(driver)
  if not ip then return end
  local data = http_json("GET", string.format("http://%s:%d/api/devices", ip, HTTP_PORT))
  if not data or type(data.devices) ~= "table" then
    cached_bridge_ip = nil
    return
  end
  local by_zid = {}
  for _, item in ipairs(data.devices) do
    if item.zid then by_zid[item.zid] = item end
  end
  for _, dev in ipairs(driver:get_devices()) do
    local zid = dev.device_network_id:gsub("^ring%-", "")
    if by_zid[zid] then
      apply_state(dev, by_zid[zid])
    end
  end
end

local function discovery_handler(driver, _, _should_continue)
  local ip = discover_bridge(driver)
  if not ip then
    log.warn("Ring Bridge not discovered on UDP 5059")
    return
  end
  local data = http_json("GET", string.format("http://%s:%d/api/devices", ip, HTTP_PORT))
  if not data or type(data.devices) ~= "table" then return end
  local existing = {}
  local inc_contact = true
  local inc_motion = true
  local inc_safety = true
  local inc_cam_lights = true
  local inc_doorbells = true
  local inc_cameras = true
  for _, dev in ipairs(driver:get_devices()) do
    existing[dev.device_network_id] = true
    if dev.preferences then
      if dev.preferences.includeContact == false then inc_contact = false end
      if dev.preferences.includeMotion == false then inc_motion = false end
      if dev.preferences.includeSafety == false then inc_safety = false end
      if dev.preferences.includeCameraLights == false then inc_cam_lights = false end
      if dev.preferences.includeDoorbells == false then inc_doorbells = false end
      if dev.preferences.includeCameras == false then inc_cameras = false end
    end
  end
  for _, item in ipairs(data.devices) do
    local prof = PROFILE_MAP[item.kind]
    local allowed = (item.discoverable ~= false)
    if item.kind == "contact" and not inc_contact then allowed = false end
    if item.kind == "motion" and not inc_motion then allowed = false end
    if (item.kind == "smoke" or item.kind == "co") and not inc_safety then allowed = false end
    if item.kind == "spotlight" and not inc_cam_lights then allowed = false end
    if item.kind == "doorbell" and not inc_doorbells then allowed = false end
    if item.kind == "camera" and not inc_cameras then allowed = false end
    if prof and item.zid and allowed then
      local dni = "ring-" .. item.zid
      if not existing[dni] then
        driver:try_create_device({
          type = "LAN",
          device_network_id = dni,
          label = item.name or ("Ring " .. item.kind),
          profile = prof,
          manufacturer = "Ring",
          model = item.kind
        })
      end
    end
  end
end

local function command_set_mode(driver, device, command)
  local mode = (command.args and (command.args.mode or command.args[1])) or ""
  local ip = discover_bridge(driver)
  if not ip or mode == "" then return end
  local res = http_json("POST", string.format("http://%s:%d/api/mode", ip, HTTP_PORT), { mode = mode })
  if res and res.ok then
    device:emit_event(CAP_MODE.alarmMode(mode))
  end
end

local function command_switch(driver, device, command)
  local on = (command.command == "on")
  local comp = command.component or "main"
  local ip = discover_bridge(driver)
  if not ip then return end
  local zid = device.device_network_id:gsub("^ring%-", "")
  if comp == "siren" then
    local res = http_json("POST", string.format("http://%s:%d/api/camera-siren", ip, HTTP_PORT), {
      zid = zid,
      action = on and "on" or "off"
    })
    if res and res.ok and device.profile.components.siren then
      device:emit_component_event(device.profile.components.siren,
        on and capabilities.switch.switch.on() or capabilities.switch.switch.off())
    end
    return
  end
  local res = http_json("POST", string.format("http://%s:%d/api/light", ip, HTTP_PORT), {
    zid = zid,
    state = on and "on" or "off"
  })
  if res and res.ok then
    device:emit_event(on and capabilities.switch.switch.on() or capabilities.switch.switch.off())
  end
end

local function command_alarm(driver, device, command)
  local cmd_name = command.command
  local ip = discover_bridge(driver)
  if not ip then return end
  local is_cam = (device.model == "spotlight" or device.model == "camera")
  local url = is_cam
    and string.format("http://%s:%d/api/camera-siren", ip, HTTP_PORT)
    or string.format("http://%s:%d/api/siren", ip, HTTP_PORT)
  local zid = device.device_network_id:gsub("^ring%-", "")
  if cmd_name == "off" then
    local res = http_json("POST", url, { zid = zid, action = "off" })
    if res and res.ok then
      device:emit_event(capabilities.alarm.alarm("off"))
    end
  elseif cmd_name == "siren" or cmd_name == "both" then
    local res = http_json("POST", url, { zid = zid, action = "on" })
    if res and res.ok then
      device:emit_event(capabilities.alarm.alarm("siren"))
    end
  end
end

local function device_init(driver, device)
  if device:supports_capability_by_id("button") then
    device:emit_event(capabilities.button.supportedButtonValues({ "pushed" }, { visibility = { displayed = false } }))
  end
  cosock.spawn(function() sync_all(driver) end)
end

local ring_driver = Driver("ring-alarm-bridge", {
  discovery = discovery_handler,
  lifecycle_handlers = {
    init = device_init,
    added = device_init
  },
  capability_handlers = {
    [CAP_MODE.ID] = {
      [CAP_MODE.commands.setAlarmMode.NAME] = command_set_mode
    },
    [capabilities.switch.ID] = {
      [capabilities.switch.commands.on.NAME] = command_switch,
      [capabilities.switch.commands.off.NAME] = command_switch
    },
    [capabilities.alarm.ID] = {
      [capabilities.alarm.commands.off.NAME] = command_alarm,
      [capabilities.alarm.commands.siren.NAME] = command_alarm,
      [capabilities.alarm.commands.both.NAME] = command_alarm
    },
    [capabilities.refresh.ID] = {
      [capabilities.refresh.commands.refresh.NAME] = function(driver) for _, d in ipairs(driver:get_devices()) do d:set_field("last_sig", nil) end sync_all(driver) end
    }
  }
})

ring_driver:call_on_schedule(5, function()
  sync_all(ring_driver)
end, "ring-poll")

ring_driver:run()
