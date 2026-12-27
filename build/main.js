"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var utils = __toESM(require("@iobroker/adapter-core"));
var import_controlMapper = require("./lib/controlMapper");
var import_homeApiClient = require("./lib/homeApiClient");
var import_retry = require("./lib/retry");
var import_privacy = require("./lib/privacy");
var import_writeController = require("./lib/writeController");
const DEFAULT_POLLING_INTERVAL_SECONDS = 300;
const MIN_POLLING_INTERVAL_SECONDS = 30;
const MAX_POLLING_INTERVAL_SECONDS = 86400;
const CONTROL_READBACK_DELAY_MS = 2e3;
const SSE_RECONNECT_DELAY_MS = 5e3;
class Liebherr extends utils.Adapter {
  client;
  pollTimer;
  pollingIntervalMs = DEFAULT_POLLING_INTERVAL_SECONDS * 1e3;
  consecutiveFailures = 0;
  knownDevices = /* @__PURE__ */ new Map();
  writableControls = /* @__PURE__ */ new Map();
  subscribedWritableStates = /* @__PURE__ */ new Set();
  writesInProgress = /* @__PURE__ */ new Set();
  sseSessions = /* @__PURE__ */ new Map();
  enableSse = true;
  unloading = false;
  /** @param options Adapter startup options supplied by js-controller. */
  constructor(options = {}) {
    super({
      ...options,
      name: "liebherr"
    });
    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }
  async onReady() {
    var _a;
    await this.setConnection(false);
    this.pollingIntervalMs = this.getPollingIntervalMs(this.config.pollingInterval);
    this.enableSse = this.config.enableSse !== false;
    const apiKey = (_a = this.config.apiKey) == null ? void 0 : _a.trim();
    if (!apiKey) {
      this.log.warn("No Liebherr HomeAPI key is configured");
      return;
    }
    await this.extendObject("devices", {
      type: "folder",
      common: { name: "Liebherr devices" },
      native: {}
    });
    await this.loadKnownDevices();
    this.client = new import_homeApiClient.HomeApiClient(apiKey);
    await this.pollAndSchedule();
  }
  getPollingIntervalMs(configuredInterval) {
    if (!Number.isFinite(configuredInterval)) {
      return DEFAULT_POLLING_INTERVAL_SECONDS * 1e3;
    }
    const seconds = Math.min(
      MAX_POLLING_INTERVAL_SECONDS,
      Math.max(MIN_POLLING_INTERVAL_SECONDS, Math.round(configuredInterval))
    );
    if (seconds !== configuredInterval) {
      this.log.warn(
        `Polling interval ${configuredInterval} seconds is outside the supported range; using ${seconds} seconds`
      );
    }
    return seconds * 1e3;
  }
  async loadKnownDevices() {
    const objects = await this.getAdapterObjectsAsync();
    for (const object of Object.values(objects)) {
      if (object.type !== "device" || typeof object.native.deviceId !== "string") {
        continue;
      }
      const relativeId = object._id.startsWith(`${this.namespace}.`) ? object._id.slice(this.namespace.length + 1) : object._id;
      const deviceKey = relativeId.split(".")[1];
      if (deviceKey) {
        this.knownDevices.set(object.native.deviceId, deviceKey);
      }
    }
  }
  async pollAndSchedule() {
    if (this.unloading || !this.client) {
      return;
    }
    let nextDelay = this.pollingIntervalMs;
    try {
      const errors = await this.pollOnce();
      if (errors.length === 0) {
        const recovered = this.consecutiveFailures > 0;
        this.consecutiveFailures = 0;
        await this.setConnection(true);
        if (recovered) {
          this.log.info("HomeAPI polling recovered; resuming the configured polling interval");
        }
      } else {
        this.consecutiveFailures++;
        await this.setConnection(false);
        nextDelay = Math.max(
          ...errors.map(
            (error) => (0, import_retry.calculateRetryDelay)(this.pollingIntervalMs, this.consecutiveFailures, error)
          )
        );
      }
    } catch (error) {
      this.consecutiveFailures++;
      await this.setConnection(false);
      this.logApiError(error, "discovering devices");
      nextDelay = (0, import_retry.calculateRetryDelay)(this.pollingIntervalMs, this.consecutiveFailures, error);
    }
    if (!this.unloading) {
      if (this.consecutiveFailures > 0) {
        this.log.warn(
          `HomeAPI polling failed (consecutive failures: ${this.consecutiveFailures}); next attempt in ${Math.ceil(nextDelay / 1e3)} seconds`
        );
      }
      this.pollTimer = this.setTimeout(() => void this.pollAndSchedule(), nextDelay);
    }
  }
  async pollOnce() {
    const client = this.client;
    if (!client) {
      return [];
    }
    const devices = await client.getDevices();
    const reconciliation = (0, import_controlMapper.reconcileDeviceIds)(
      this.knownDevices.keys(),
      devices.map((device) => device.deviceId)
    );
    for (const missingDeviceId of reconciliation.missing) {
      this.stopSseSession(missingDeviceId);
      const deviceKey = this.knownDevices.get(missingDeviceId);
      if (deviceKey) {
        await this.disableDeviceWrites(deviceKey);
        await this.updateState(
          `devices.${deviceKey}.info.available`,
          "Device available",
          "indicator.reachable",
          "boolean",
          false
        );
      }
    }
    const errors = [];
    for (const device of devices) {
      const deviceKey = await this.updateDevice(device);
      try {
        await this.syncDeviceControls(device.deviceId, deviceKey);
        this.ensureSseSession(device.deviceId, deviceKey);
      } catch (error) {
        errors.push(error);
        await this.disableDeviceWrites(deviceKey);
        await this.setState(`devices.${deviceKey}.info.available`, { val: false, ack: true });
        this.logApiError(error, `reading controls for device ${(0, import_privacy.maskDeviceId)(device.deviceId)}`);
      }
    }
    return errors;
  }
  async syncDeviceControls(deviceId, deviceKey) {
    const client = this.client;
    if (!client) {
      throw new import_homeApiClient.LiebherrNetworkError();
    }
    const controls = await client.getControls(deviceId);
    await this.applyControls(deviceId, deviceKey, controls, true);
  }
  async applyControls(deviceId, deviceKey, controls, disableMissingWrites) {
    const seenWritableIds = /* @__PURE__ */ new Set();
    for (const control of controls) {
      const mapping = (0, import_controlMapper.mapControl)(control);
      if (!mapping) {
        this.log.debug(`Unsupported or malformed control type "${control.type}" (${control.name}) ignored`);
        continue;
      }
      if (mapping.scope === "zone" && mapping.zoneId !== void 0) {
        await this.updateZoneControl(
          deviceId,
          deviceKey,
          mapping.zoneId,
          mapping.zonePosition,
          mapping.states,
          seenWritableIds
        );
      } else {
        await this.updateDeviceControl(deviceId, deviceKey, mapping.states, seenWritableIds);
      }
    }
    if (disableMissingWrites) {
      await this.disableDeviceWrites(deviceKey, seenWritableIds);
    }
  }
  ensureSseSession(deviceId, deviceKey) {
    if (!this.enableSse || this.unloading) {
      return;
    }
    const existing = this.sseSessions.get(deviceId);
    if (existing) {
      existing.deviceKey = deviceKey;
      return;
    }
    const session = { deviceId, deviceKey, consecutiveFailures: 0 };
    this.sseSessions.set(deviceId, session);
    this.connectSse(session);
  }
  connectSse(session) {
    const client = this.client;
    if (this.unloading || !client || this.sseSessions.get(session.deviceId) !== session) {
      return;
    }
    const controller = new AbortController();
    let streamOpened = false;
    session.controller = controller;
    void client.streamControls(
      session.deviceId,
      {
        onOpen: () => {
          streamOpened = true;
          session.consecutiveFailures = 0;
          this.log.debug(`Realtime stream connected for device ${(0, import_privacy.maskDeviceId)(session.deviceId)}`);
        },
        onControls: async (controls) => {
          await this.applyControls(session.deviceId, session.deviceKey, controls, false);
          await this.setState(`devices.${session.deviceKey}.info.available`, { val: true, ack: true });
          await this.setConnection(true);
          session.consecutiveFailures = 0;
        },
        onMalformedEvent: () => {
          this.log.warn(
            `Malformed realtime control event ignored for device ${(0, import_privacy.maskDeviceId)(session.deviceId)}`
          );
        }
      },
      controller.signal
    ).then(() => {
      if (!controller.signal.aborted) {
        this.scheduleSseReconnect(session, new import_homeApiClient.LiebherrNetworkError());
      }
    }).catch((error) => {
      if (!controller.signal.aborted) {
        if (streamOpened && error instanceof import_homeApiClient.LiebherrNetworkError) {
          this.log.debug(
            `Realtime stream interrupted for device ${(0, import_privacy.maskDeviceId)(session.deviceId)}; reconnecting`
          );
        } else {
          this.logApiError(
            error,
            `receiving realtime updates for device ${(0, import_privacy.maskDeviceId)(session.deviceId)}`
          );
        }
        this.scheduleSseReconnect(session, error);
      }
    });
  }
  scheduleSseReconnect(session, error) {
    if (this.unloading || this.sseSessions.get(session.deviceId) !== session) {
      return;
    }
    session.controller = void 0;
    session.consecutiveFailures++;
    const delay = this.calculateSseReconnectDelay(session.consecutiveFailures, error);
    this.log.debug(
      `Realtime stream for device ${(0, import_privacy.maskDeviceId)(session.deviceId)} reconnects in ${Math.ceil(delay / 1e3)} seconds`
    );
    session.reconnectTimer = this.setTimeout(() => {
      session.reconnectTimer = void 0;
      this.connectSse(session);
    }, delay);
  }
  calculateSseReconnectDelay(consecutiveFailures, error) {
    if (error instanceof import_homeApiClient.LiebherrApiError && (error.status === 404 || error.status === 412 || error.status === 422 || error.status === 429)) {
      return (0, import_retry.calculateRetryDelay)(this.pollingIntervalMs, consecutiveFailures, error);
    }
    return (0, import_retry.calculateRetryDelay)(SSE_RECONNECT_DELAY_MS, consecutiveFailures, error);
  }
  stopSseSession(deviceId) {
    var _a;
    const session = this.sseSessions.get(deviceId);
    if (!session) {
      return;
    }
    this.sseSessions.delete(deviceId);
    (_a = session.controller) == null ? void 0 : _a.abort();
    this.clearTimeout(session.reconnectTimer);
  }
  async updateDevice(device) {
    var _a, _b, _c;
    const deviceKey = (_a = this.knownDevices.get(device.deviceId)) != null ? _a : (0, import_controlMapper.toIdSegment)(device.deviceId);
    this.knownDevices.set(device.deviceId, deviceKey);
    const deviceRoot = `devices.${deviceKey}`;
    await this.extendObject(deviceRoot, {
      type: "device",
      common: { name: (_c = (_b = device.nickname) != null ? _b : device.deviceName) != null ? _c : device.deviceId },
      native: { deviceId: device.deviceId }
    });
    await this.extendObject(`${deviceRoot}.info`, {
      type: "channel",
      common: { name: "Device information" },
      native: {}
    });
    await this.updateState(`${deviceRoot}.info.deviceId`, "Device ID", "text", "string", device.deviceId);
    await this.updateOptionalTextState(`${deviceRoot}.info.nickname`, "Nickname", device.nickname);
    await this.updateOptionalTextState(`${deviceRoot}.info.deviceName`, "Device name", device.deviceName);
    await this.updateOptionalTextState(`${deviceRoot}.info.deviceType`, "Device type", device.deviceType);
    await this.updateOptionalTextState(`${deviceRoot}.info.imageUrl`, "Image URL", device.imageUrl, "text.url");
    await this.updateState(
      `${deviceRoot}.info.available`,
      "Device available",
      "indicator.reachable",
      "boolean",
      true
    );
    return deviceKey;
  }
  async updateOptionalTextState(id, name, value, role = "text") {
    if (value !== void 0) {
      await this.updateState(id, name, role, "string", value);
    }
  }
  async updateDeviceControl(deviceId, deviceKey, states, seenWritableIds) {
    const channelId = `devices.${deviceKey}.controls`;
    await this.extendObject(channelId, {
      type: "channel",
      common: { name: "Device controls" },
      native: {}
    });
    await this.updateMappedStates(deviceId, channelId, states, seenWritableIds);
  }
  async updateZoneControl(deviceId, deviceKey, zoneId, zonePosition, states, seenWritableIds) {
    const channelId = `devices.${deviceKey}.zone_${(0, import_controlMapper.toIdSegment)(String(zoneId))}`;
    await this.extendObject(channelId, {
      type: "channel",
      common: { name: zonePosition ? `Zone ${zoneId} (${zonePosition})` : `Zone ${zoneId}` },
      native: { zoneId }
    });
    await this.updateState(`${channelId}.zoneId`, "Zone ID", "value", "number", zoneId);
    if (zonePosition !== void 0) {
      await this.updateState(`${channelId}.position`, "Zone position", "text", "string", zonePosition);
    }
    await this.updateMappedStates(deviceId, channelId, states, seenWritableIds);
  }
  async updateMappedStates(deviceId, channelId, states, seenWritableIds) {
    var _a;
    for (const state of states) {
      const relativeId = `${channelId}.${state.id}`;
      await this.extendObject(relativeId, {
        type: "state",
        common: state.common,
        native: (_a = state.native) != null ? _a : {}
      });
      await this.setState(relativeId, { val: state.value, ack: true });
      const writableId = this.registerWritableState(deviceId, relativeId, state);
      if (writableId) {
        seenWritableIds.add(writableId);
      }
    }
  }
  registerWritableState(deviceId, relativeId, state) {
    if (!state.common.write || !state.native) {
      return void 0;
    }
    const native = state.native;
    let control;
    if (native.controlType === "TemperatureControl" && state.id === "targetTemperature" && typeof native.zoneId === "number" && typeof native.unit === "string" && typeof native.min === "number" && typeof native.max === "number") {
      const steps = Array.isArray(native.setTemperatureSteps) ? native.setTemperatureSteps.filter(
        (step) => typeof step === "number" && Number.isFinite(step)
      ) : void 0;
      control = {
        kind: "temperature",
        deviceId,
        zoneId: native.zoneId,
        unit: native.unit,
        min: native.min,
        max: native.max,
        steps,
        stepsEnabled: native.setTemperatureStepsEnabled === true
      };
    } else if (native.controlType === "ToggleControl" && typeof native.controlName === "string" && (typeof native.zoneId === "number" || native.zoneId === void 0)) {
      control = {
        kind: "toggle",
        deviceId,
        controlName: native.controlName,
        ...typeof native.zoneId === "number" ? { zoneId: native.zoneId } : {}
      };
    } else if (native.controlType === "IceMakerControl" && state.id === "icemaker" && typeof native.zoneId === "number" && typeof native.hasMaxIce === "boolean") {
      control = {
        kind: "icemaker",
        deviceId,
        zoneId: native.zoneId,
        allowedModes: native.hasMaxIce ? ["OFF", "ON", "MAX_ICE"] : ["OFF", "ON"]
      };
    }
    if (!control) {
      this.log.warn(
        `Writable state ${(0, import_privacy.redactDeviceId)(relativeId, deviceId)} has incomplete HomeAPI metadata and will remain inactive`
      );
      return void 0;
    }
    const fullId = `${this.namespace}.${relativeId}`;
    this.writableControls.set(fullId, control);
    if (!this.subscribedWritableStates.has(relativeId)) {
      this.subscribeStates(relativeId);
      this.subscribedWritableStates.add(relativeId);
    }
    return fullId;
  }
  async disableDeviceWrites(deviceKey, keep = /* @__PURE__ */ new Set()) {
    const prefix = `${this.namespace}.devices.${deviceKey}.`;
    for (const [fullId] of this.writableControls) {
      if (!fullId.startsWith(prefix) || keep.has(fullId)) {
        continue;
      }
      this.writableControls.delete(fullId);
      const relativeId = fullId.slice(this.namespace.length + 1);
      this.unsubscribeStates(relativeId);
      this.subscribedWritableStates.delete(relativeId);
      await this.extendObject(relativeId, { common: { write: false } });
    }
  }
  async onStateChange(id, state) {
    if (!state || state.ack || this.unloading) {
      return;
    }
    const control = this.writableControls.get(id);
    if (!control) {
      return;
    }
    if (this.writesInProgress.has(id)) {
      this.log.warn(`Ignoring overlapping write to ${(0, import_privacy.redactDeviceId)(id, control.deviceId)}`);
      return;
    }
    const client = this.client;
    if (!client) {
      this.log.warn(
        `Cannot write ${(0, import_privacy.redactDeviceId)(id, control.deviceId)} because the HomeAPI client is not available`
      );
      return;
    }
    this.writesInProgress.add(id);
    try {
      await (0, import_writeController.processStateWrite)(
        state,
        control,
        (operation) => this.sendControlWrite(client, operation),
        () => this.delay(CONTROL_READBACK_DELAY_MS),
        async () => {
          const deviceKey = this.knownDevices.get(control.deviceId);
          if (!deviceKey) {
            throw new import_homeApiClient.LiebherrResponseError(
              "The written device is not part of the current discovery result"
            );
          }
          await this.syncDeviceControls(control.deviceId, deviceKey);
        }
      );
      await this.setConnection(true);
    } catch (error) {
      if (error instanceof import_writeController.ControlValidationError) {
        this.log.warn(`Rejected invalid write to ${(0, import_privacy.redactDeviceId)(id, control.deviceId)}: ${error.message}`);
      } else {
        await this.setConnection(false);
        this.logApiError(error, `writing ${(0, import_privacy.redactDeviceId)(id, control.deviceId)}`);
      }
    } finally {
      this.writesInProgress.delete(id);
    }
  }
  async sendControlWrite(client, operation) {
    if (operation.kind === "temperature") {
      await client.setTemperature(operation.deviceId, operation.request);
    } else if (operation.kind === "toggle") {
      await client.setToggle(operation.deviceId, operation.controlName, operation.request);
    } else {
      await client.setIceMaker(operation.deviceId, operation.request);
    }
  }
  async updateState(id, name, role, type, value) {
    await this.extendObject(id, {
      type: "state",
      common: {
        name,
        type,
        role,
        read: true,
        write: false
      },
      native: {}
    });
    await this.setState(id, { val: value, ack: true });
  }
  async setConnection(connected) {
    await this.setState("info.connection", { val: connected, ack: true });
  }
  logApiError(error, operation) {
    var _a;
    if (error instanceof import_homeApiClient.LiebherrApiError) {
      switch (error.status) {
        case 401:
          this.log.error(`HomeAPI authentication failed while ${operation}; check the configured API key`);
          return;
        case 403:
          this.log.error(`HomeAPI access was forbidden while ${operation}`);
          return;
        case 404:
          this.log.warn(`HomeAPI resource was not found while ${operation}`);
          return;
        case 412:
          this.log.warn(`HomeAPI precondition failed while ${operation}`);
          return;
        case 422:
          this.log.warn(`HomeAPI rejected the request while ${operation}`);
          return;
        case 429: {
          const retry = error.retryAfterMs ? `; retrying in at least ${Math.ceil(error.retryAfterMs / 1e3)} seconds` : "";
          this.log.warn(`HomeAPI rate limit reached while ${operation}${retry}`);
          return;
        }
        case 500:
        case 503:
          this.log.warn(`HomeAPI is temporarily unavailable (HTTP ${error.status}) while ${operation}`);
          return;
        default:
          this.log.warn(`HomeAPI returned HTTP ${(_a = error.status) != null ? _a : "unknown"} while ${operation}`);
          return;
      }
    }
    if (error instanceof import_homeApiClient.LiebherrNetworkError) {
      this.log.warn(`Network error while ${operation}`);
      return;
    }
    if (error instanceof import_homeApiClient.LiebherrResponseError) {
      this.log.error(`Malformed HomeAPI response while ${operation}`);
      return;
    }
    this.log.error(`Unexpected error while ${operation}`);
  }
  onUnload(callback) {
    this.unloading = true;
    this.clearTimeout(this.pollTimer);
    this.pollTimer = void 0;
    for (const deviceId of [...this.sseSessions.keys()]) {
      this.stopSseSession(deviceId);
    }
    this.writableControls.clear();
    this.subscribedWritableStates.clear();
    void this.setConnection(false).catch(
      (error) => this.log.debug(`Could not reset connection state during unload: ${error.message}`)
    ).finally(callback);
  }
}
if (require.main !== module) {
  module.exports = (options) => new Liebherr(options);
} else {
  new Liebherr();
}
//# sourceMappingURL=main.js.map
