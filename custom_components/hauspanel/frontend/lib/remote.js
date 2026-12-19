// Remote control for a media player: the arrows of the remote that belongs to it, next to the player.
// Every integration names its buttons differently, so each one gets its own list. Only the few keys
// a remote really needs are here: arrows, OK, back, home, menu. Everything else stays in the player.
import { h, icon, supports, slider } from "./util.js";
import { MEDIA, roundBtn } from "./domains.js";
import { t } from "./i18n.js";

/**
 * The button names per integration: up, down, left, right, OK, back, home, menu.
 * Taken from each integration's own documentation; `webostv` is the odd one out, see remoteFor().
 */
export const PLATFORM_KEYS = {
  apple_tv: { up: "up", down: "down", left: "left", right: "right", ok: "select", back: "menu", home: "home", menu: "top_menu" },
  androidtv_remote: { up: "DPAD_UP", down: "DPAD_DOWN", left: "DPAD_LEFT", right: "DPAD_RIGHT", ok: "DPAD_CENTER", back: "BACK", home: "HOME", menu: "MENU" },
  androidtv: { up: "UP", down: "DOWN", left: "LEFT", right: "RIGHT", ok: "CENTER", back: "BACK", home: "HOME", menu: "MENU" },
  roku: { up: "up", down: "down", left: "left", right: "right", ok: "select", back: "back", home: "home", menu: "info" },
  samsungtv: { up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT", ok: "KEY_ENTER", back: "KEY_RETURN", home: "KEY_HOME", menu: "KEY_MENU" },
  braviatv: { up: "Up", down: "Down", left: "Left", right: "Right", ok: "Confirm", back: "Return", home: "Home", menu: "ActionMenu" },
  philips_js: { up: "CursorUp", down: "CursorDown", left: "CursorLeft", right: "CursorRight", ok: "Confirm", back: "Back", home: "Home", menu: "Options" },
  webostv: { up: "UP", down: "DOWN", left: "LEFT", right: "RIGHT", ok: "ENTER", back: "BACK", home: "HOME", menu: "MENU" },
  grandbeing_mx1616: {},
};

/** A held arrow repeats about this often. */
export const REPEAT_MS = 300;

/** Every this much travel on the touchpad sends one arrow. */
export const SWIPE_PX = 40;

/** Moving less than this is not a swipe but a tap, and a tap means OK. */
export const TAP_PX = 10;

/** The order the buttons are drawn in, with their icon and text. */
const PAD = [["up", "mdi:chevron-up", "rc_up"], ["left", "mdi:chevron-left", "rc_left"], ["right", "mdi:chevron-right", "rc_right"], ["down", "mdi:chevron-down", "rc_down"]];
const NAV = [["back", "mdi:arrow-u-left-top", "back"], ["home", "mdi:home-outline", "rc_home"], ["menu", "mdi:menu", "menu"]];

export function swipeKeys(dx, dy, step = SWIPE_PX) {
  const sideways = Math.abs(dx) >= Math.abs(dy);
  const main = sideways ? dx : dy;
  const count = Math.floor(Math.abs(main) / step);
  if (!count) return { key: null, count: 0, rest: main, tap: Math.abs(dx) < TAP_PX && Math.abs(dy) < TAP_PX };
  const key = sideways ? (main > 0 ? "right" : "left") : (main > 0 ? "down" : "up");
  return { key, count, rest: main - Math.sign(main) * count * step, tap: false };
}

export function remoteFor(hass, mediaPlayerId) {
  const reg = hass?.entities?.[mediaPlayerId];
  if (!reg) return null;
  if (reg.device_id) {
    for (const [id, e] of Object.entries(hass.entities)) {
      if (!id.startsWith("remote.") || e.device_id !== reg.device_id) continue;
      const keys = PLATFORM_KEYS[e.platform];
      if (!keys || !hass.states?.[id]) continue;
      return { type: "remote", entity: id, platform: e.platform, keys };
    }
  }
  if (reg.platform === "webostv") return { type: "webostv", entity: mediaPlayerId, platform: "webostv", keys: PLATFORM_KEYS.webostv };
  return null;
}

export function sendKey(hass, rc, key) {
  const cmd = rc?.keys?.[key];
  if (!cmd) return null;
  return rc.type === "webostv"
    ? hass.callService("webostv", "button", { entity_id: rc.entity, button: cmd })
    : hass.callService("remote", "send_command", { entity_id: rc.entity, command: cmd });
}

function touchpad(press) {
  const el = h("div", { class: "hp-rc-touch", role: "button", "aria-label": t("rc_touch_hint") },
    icon("mdi:gesture-swipe", "hp-rc-touch-ic"));
  let accX = 0, accY = 0, travel = 0, prevX = 0, prevY = 0, sent = false, down = false, timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  const repeat = (key) => {
    stop();
    timer = setInterval(() => (el.isConnected ? press(key) : stop()), REPEAT_MS);
  };
  el.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    e.preventDefault();
    stop();
    try { el.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    accX = accY = travel = 0;
    sent = false;
    down = true;
    prevX = e.clientX;
    prevY = e.clientY;
    el.classList.add("down");
  });
  el.addEventListener("pointermove", (e) => {
    if (!down) return;
    const mx = e.clientX - prevX;
    const my = e.clientY - prevY;
    prevX = e.clientX;
    prevY = e.clientY;
    accX += mx;
    accY += my;
    travel += Math.abs(mx) + Math.abs(my);
    const g = swipeKeys(accX, accY);
    if (!g.count) return;
    for (let i = 0; i < g.count; i++) press(g.key);
    sent = true;
    if (g.key === "left" || g.key === "right") { accX = g.rest; accY = 0; } else { accY = g.rest; accX = 0; }
    repeat(g.key);
  });
  const end = () => {
    if (!down) return;
    down = false;
    el.classList.remove("down");
    stop();
    if (!sent && travel < TAP_PX) press("ok");
  };
  for (const ev of ["pointerup", "pointercancel"]) el.addEventListener(ev, end);
  return el;
}
async function buildUniversalRemoteCard(ctx, entityId) {
  const ent = ctx.hass?.entities?.[entityId];
  const dev = ent?.device_id ? ctx.hass?.devices?.[ent.device_id] : null;
  const areaId = ent?.area_id || dev?.area_id || ctx.model?.areaOf?.[entityId] || "";

  if (areaId && ctx.hass?.states?.["input_text.area_activa_remoto"]) {
    ctx.hass.callService("input_text", "set_value", {
      entity_id: "input_text.area_activa_remoto",
      value: areaId,
    });
  }

  const cfgRes = await ctx.hass.callWS({
    type: "script/config",
    entity_id: "script.remoto_universal_por_area_popup",
  });
  const seq = cfgRes?.config?.sequence || cfgRes?.sequence || [];
  const popupStep = seq.find((s) => s?.data?.content);
  if (!popupStep?.data?.content) {
    throw new Error("No se encontró content en remoto_universal_por_area_popup");
  }

  const rawJson = JSON.stringify(popupStep.data.content)
    .replace(/\{\{\s*area\s*\}\}/g, areaId)
    .replace(/'\s*~\s*area\s*~\s*'/g, areaId);
  const cardConfig = JSON.parse(rawJson);

  const helpers = await window.loadCardHelpers();
  const cardEl = await helpers.createCardElement(cardConfig);
  cardEl.hass = ctx.hass;
  return cardEl;
}

export function remoteView(ctx, entityId, rc) {
  if (rc?.platform === "grandbeing_mx1616") {
    const el = h("div", {
      class: "hp-rc",
      style: "width:100%;max-width:440px;margin:0 auto;padding:8px 4px;",
    });
    let cardEl = null;
    el.update = (hs) => {
      if (cardEl) cardEl.hass = hs;
    };
    buildUniversalRemoteCard(ctx, entityId)
      .then((c) => {
        cardEl = c;
        cardEl.hass = ctx.hass;
        el.replaceChildren(cardEl);
      })
      .catch((err) => {
        el.replaceChildren(
          h("div", { class: "hp-sub", style: "padding:16px;text-align:center;" }, String(err.message || err))
        );
      });
    return el;
  }

  const call = (svc, data = {}) => ctx.hass.callService("media_player", svc, { entity_id: entityId, ...data });
  const press = (key) => sendKey(ctx.hass, rc, key);

  const arrow = (key, ic, label) => {
    const b = h("button", { class: "hp-round", "aria-label": t(label), title: t(label) }, icon(ic));
    let timer = null;
    const stop = () => { clearInterval(timer); timer = null; };
    b.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      e.preventDefault();
      stop();
      press(key);
      timer = setInterval(() => (b.isConnected ? press(key) : stop()), REPEAT_MS);
    });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, stop);
    return b;
  };

  const pad = h("div", { class: "hp-rc-pad" },
    ...PAD.map(([key, ic, label]) => {
      const b = arrow(key, ic, label);
      b.classList.add(`hp-rc-${key}`);
      return b;
    }),
    roundBtn("mdi:circle-medium", t("rc_ok"), () => press("ok"), "main hp-rc-ok"));

  const touch = touchpad(press);

  const nav = h("div", { class: "hp-rc-row hp-rc-nav" },
    ...NAV.map(([key, ic, label]) => roundBtn(ic, t(label), () => press(key))));

  const mute = roundBtn("mdi:volume-high", t("mute"), () => call("volume_mute", { is_volume_muted: !ctx.hass.states[entityId]?.attributes.is_volume_muted }));
  const down = roundBtn("mdi:minus", t("volume"), () => call("volume_down"));
  const up = roundBtn("mdi:plus", t("volume"), () => call("volume_up"));
  const vol = slider({ value: 0, cls: "volume", label: t("volume"), onChange: (v) => call("volume_set", { volume_level: v / 100 }) });
  const volBox = h("div", { class: "hp-rc-row hp-rc-vol" }, mute, down, vol, up);
  const volLabel = h("div", { class: "hp-group-label" }, t("volume"));

  const chips = h("div", { class: "hp-rc-chips" });
  const srcBox = h("div", { class: "hp-rc-sources" }, h("div", { class: "hp-group-label" }, t("rc_source")), chips);

  const play = roundBtn("mdi:play", t("play_pause"), () => call("media_play_pause"), "main");
  const prev = roundBtn("mdi:skip-previous", t("previous"), () => call("media_previous_track"));
  const next = roundBtn("mdi:skip-next", t("next"), () => call("media_next_track"));
  const playBox = h("div", { class: "hp-rc-row hp-rc-play" }, prev, play, next);

  const hint = h("div", { class: "hp-sub hp-rc-hint" }, t("rc_touch_hint"));
  const seg = h("div", { class: "hp-seg hp-rc-pick" });
  let mode = ctx.settings.device.remotePad?.[entityId] === "pad" ? "pad" : "touch";
  const paintMode = () => {
    touch.hidden = mode !== "touch";
    pad.hidden = mode !== "pad";
    hint.hidden = mode !== "touch";
    for (const b of seg.children) b.classList.toggle("active", b.dataset.pad === mode);
  };
  for (const [key, label] of [["touch", t("rc_touchpad")], ["pad", t("rc_dpad")]]) {
    const b = h("button", { dataset: { pad: key } }, label);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      mode = key;
      paintMode();
      ctx.settings.setDevice("remotePad", { ...(ctx.settings.device.remotePad || {}), [entityId]: key });
    });
    seg.append(b);
  }

  const el = h("div", { class: "hp-rc" },
    h("div", { class: "hp-rc-padbox" }, touch, pad),
    h("div", { class: "hp-rc-padfoot" }, hint, seg),
    nav, playBox, volLabel, volBox, srcBox);
  paintMode();

  let lastList = null;
  el.update = (hass) => {
    const st = hass.states[entityId];
    if (!st) return;
    const a = st.attributes;
    play.querySelector("ha-icon").icon = st.state === "playing" ? "mdi:pause" : "mdi:play";
    prev.hidden = !supports(st, MEDIA.PREVIOUS);
    next.hidden = !supports(st, MEDIA.NEXT);
    playBox.hidden = !supports(st, MEDIA.PAUSE) && !supports(st, MEDIA.PLAY);
    mute.hidden = !supports(st, MEDIA.VOLUME_MUTE);
    mute.querySelector("ha-icon").icon = a.is_volume_muted ? "mdi:volume-off" : "mdi:volume-high";
    const step = supports(st, MEDIA.VOLUME_STEP);
    down.hidden = !step;
    up.hidden = !step;
    vol.hidden = !supports(st, MEDIA.VOLUME_SET);
    if (!vol.hidden) vol.update(Math.round((a.volume_level ?? 0) * 100));
    volBox.hidden = mute.hidden && vol.hidden && !step;
    volLabel.hidden = volBox.hidden;
    const list = supports(st, MEDIA.SELECT_SOURCE) ? a.source_list || [] : [];
    srcBox.hidden = !list.length;
    if (lastList !== list.join("|")) {
      lastList = list.join("|");
      chips.replaceChildren(...list.map((s) => {
        const b = h("button", { class: "hp-chip", dataset: { src: s } }, s);
        b.addEventListener("click", (e) => { e.stopPropagation(); call("select_source", { source: s }); });
        return b;
      }));
    }
    for (const b of chips.children) b.classList.toggle("active", b.dataset.src === a.source);
  };
  el.update(ctx.hass);
  return el;
}
