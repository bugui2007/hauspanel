// Room popup: a glowing card with the temperature ring on top, big control tiles (light, shades, music, switches),
// the room's own devices, scenes, and closed sections with every lamp, shade, switch and player.
import { h, icon, domainOf, slider, toggleSwitch, lightColor, entityName, fmtState } from "./util.js";
import { isOn, roomPresence, dedupeGroups, countedLights, trackedOf, camerasOf, presenceSkip, presenceSources, tooHot, hideMatcher } from "./model.js";
import { roomDoors, doorsOpen } from "./doors.js";
import { PRESENCE_LOOK } from "./layouts.js";
import { liveVideo } from "./camera.js";
import { extraCameras } from "./securityview.js";
import { entityIcon, tapAction, isShade, canAskBeforeSwitch, confirmFirst } from "./domains.js";
import { openSheet } from "./dialogs.js";
import { sortable } from "./drag.js";
import { openThermostat } from "./climate.js";
import { t } from "./i18n.js";
import { airLimits } from "./notices.js";
import { num, fmt, svgEl, since } from "./popkit.js";
import { openGate, isGate } from "./gate.js";
import { deviceKeyTile, deviceKeyInfo, roomItems, machineParts } from "./layouts.js";
import { createTile, editToggle, editChip, canTapSwitch } from "./tile.js";
import { withTimer, withSince, groupTimerText } from "./timers.js";
import { switchLights } from "./switching.js";
import { windowsOf, windowState, windowAjar, windowIcon } from "./windows.js";
import { roomPowerIds, roomPowerWith, roomPowerCandidates, roomPowerText, roomEnergyIds, roomTodayKwh, powerDeviceOf, energyCandidates, energyForPower } from "./powerdevice.js";

/** Which sections were opened, per room, while the panel is open. */
const OPEN = new Map();
/** A shade's position in percent; without a position closed is 0 and anything else 100. */
export const posOf = (st) => st?.attributes.current_position ?? (st?.state === "closed" ? 0 : 100);
/** Can this shade go to a position (supported_features bit 4), or only up and down? */
export const canPosition = (hass, id) => !!((hass.states[id]?.attributes.supported_features ?? 4) & 4);
/**
 * The service calls that put shades at v percent: 0 closes, 100 opens, anything between sets the position;
 * shades without a position open from 50 % up and close below.
 */
export function shadeCalls(hass, ids, v) {
  if (v <= 0) return [["close_cover", ids]];
  if (v >= 100) return [["open_cover", ids]];
  const pos = ids.filter((id) => canPosition(hass, id));
  const rest = ids.filter((id) => !canPosition(hass, id));
  return [...(pos.length ? [["set_cover_position", pos, { position: v }]] : []), ...(rest.length ? [[v >= 50 ? "open_cover" : "close_cover", rest]] : [])];
}
const pctOf = (st) => (isOn(st) ? (st.attributes.brightness != null ? Math.round((st.attributes.brightness / 255) * 100) : 100) : 0);
const dimmable = (st) => (st?.attributes.supported_color_modes || []).some((m) => m !== "onoff");

/** A thermostat that only heats (a radiator valve, a floor heating), not an air conditioner. */
const heatOnly = (hass, id) => !(hass.states[id]?.attributes.hvac_modes || []).some((m) => ["cool", "heat_cool", "dry", "fan_only"].includes(m));

/**
 * The room's thermostats: one goes into the ring (the one picked under Customise, else heating first,
 * but not one that reads like a sauna), each other one gets a tile.
 * A heating thermostat or one of several gets its own name; a single air conditioner is "Air conditioning".
 */
export function climateTiles(hass, climates, pick) {
  const ring = (pick && climates.includes(pick) ? pick : null) || climates.find((id) => heatOnly(hass, id) && !tooHot(hass, id))
    || climates.find((id) => !tooHot(hass, id)) || climates.find((id) => heatOnly(hass, id)) || climates[0];
  const rest = climates.filter((id) => id !== ring);
  return { ring, tiles: rest.map((id) => ({ id, heat: heatOnly(hass, id), named: rest.length > 1 || heatOnly(hass, id) })) };
}

/** Find all camera entities belonging to an area (by entity area_id, device area_id, or model.security). */
function areaCameraIds(ctx, area) {
  const hass = ctx.hass;
  const areaId = area.id;
  const out = new Set();
  for (const id of area.all || []) {
    if (id.startsWith("camera.") && hass.states[id]) out.add(id);
  }
  for (const id of Object.keys(hass.states)) {
    if (!id.startsWith("camera.")) continue;
    const ent = hass.entities?.[id];
    const dev = ent?.device_id ? hass.devices?.[ent.device_id] : null;
    if (ent?.area_id === areaId || dev?.area_id === areaId || ctx.model?.areaOf?.[id] === areaId) {
      out.add(id);
    }
  }
  return [...out];
}

export function openRoomPopup(ctx, areaId) {
  const hass = ctx.hass;
  const area = ctx.model.areaById.get(areaId);
  if (!area) return;
  // The room's devices as arranged in HausPanel (hidden ones stay out, added ones come in).
  // Same list as the room page: machine sockets, car and heat pump parts stay inside their own tiles.
  // A part added to the room by hand (one outlet of a machine's power strip) stays.
  const parts = machineParts(ctx);
  const added = new Set(ctx.settings.cont(`room:${areaId}`).added || []);
  const arranged = ctx.settings.arrange(`room:${areaId}`, roomItems(ctx, area), (k) => !!hass.states[k] || /^(app|prn|car|pol|bel|hpu|net|bby|wbx):/.test(k)).items.filter((k) => !parts.has(k) || added.has(k));
  const tiles = arranged.filter((id) => hass.states[id]);
  // The light, shade and switch groups of the popup take every device once: a group helper added by hand
  // stands for one device, but not while its own members are in the room. A group next to its members is
  // no light of its own then; it stays a plain tile under "Other" below.
  const once = dedupeGroups(hass, tiles);
  // A light group added to the room by hand stands on top of the lights, to switch its lamps at once (A253).
  const lightGroups = addedLightGroups(hass, tiles, once, added);
  // A light marked "not counted" (word clock, aquarium) is no light of the room: it keeps its own
  // tile under "More in this room" and switches there, but it stays out of the count and the all switch.
  const lights = countedLights(ctx.settings.s, once.filter((id) => domainOf(id) === "light"));
  const shades = once.filter((id) => isShade(hass, id));
  const covers = tiles.filter((id) => domainOf(id) === "cover" && !isShade(hass, id));
  // Heating goes into the ring; every other thermostat or air conditioner gets its own tile.
  const climates = tiles.filter((id) => domainOf(id) === "climate");
  const { ring: climate, tiles: acs } = climateTiles(hass, climates, ctx.settings.s.roomClimate?.[areaId]);
  const players = tiles.filter((id) => domainOf(id) === "media_player");
  const switches = once.filter((id) => ["switch", "fan", "input_boolean"].includes(domainOf(id)) && !ctx.settings.s.meters?.[id]);
  const locks = tiles.filter((id) => domainOf(id) === "lock");
  // A window with a state sensor comes through that sensor and its contacts drop out, so it stands
  // in the popup once (#95).
  const inRoom = new Set(area.all);
  const windows = windowsOf(hass, (id) => inRoom.has(id)).map((w) => w.id);
  // Door contacts next to the windows (A205): not a gate's, not hidden in the room or by a rule.
  const hideRule = hideMatcher(hass, ctx.settings.s.hide);
  const roomHide = new Set(ctx.settings.cont(`room:${areaId}`).hidden || []);
  const doors = roomDoors(hass, area.all, (id) => !hideRule(id) && !roomHide.has(id));
  // Presence (or motion) in the room: shown only for people who switched it on (a personal choice).
  const showPresence = !!ctx.prefs?.roomMotion;
  const humidity = area.humidity;
  // Generic names ("Einschalter", "Switch 0", "Relay") get their device's name instead.
  const GENERIC = /^(einschalter|ausschalter|schalter|switch|relay|relais|power|steckdose|socket|output|kanal|channel)\b[\s\d_-]*$/i;
  const name = (id) => {
    const n = entityName(ctx.hass, id, area.name);
    if (!GENERIC.test(n.trim())) return n;
    const d = ctx.hass.devices?.[ctx.hass.entities?.[id]?.device_id];
    const dn = (d?.name_by_user || d?.name || "").replace(new RegExp(`^${area.name}\\s*`, "i"), "").trim();
    return dn || n;
  };
  const live = [];
  const stopCams = () => { for (const c of live.splice(0)) c.stop(); };
  const sheet = openSheet(ctx, { title: area.name, subtitle: area.floor?.name || "", cls: "appliance roompop", onClose: stopCams, duo: { page: true, cols: true, hero: ".hp-rp-hero2:not(.noring) > .hp-rp-dial" } });
  const updaters = [];

  // ---- the cameras of this room (A208): small, live, and only the ones you kept
  const camC = `room:${area.id}:cams`;
  const camRow = h("div", { class: "hp-rp-cams" });
  const drawCams = () => {
    stopCams();
    camRow.replaceChildren();
    const nativeCams = areaCameraIds(ctx, area);
    const addedRoomCams = (ctx.settings.cont(`room:${areaId}`).added || []).filter((id) => id.startsWith("camera.") && ctx.hass.states[id]);
    const arrangedRoomCams = arranged.filter((id) => id.startsWith("camera.") && ctx.hass.states[id]);
    const addedCamCams = (ctx.settings.cont(camC).added || []).filter((id) => id.startsWith("camera.") && ctx.hass.states[id]);
    const extra = extraCameras(ctx.hass, nativeCams);
    const defaults = [...new Set([...nativeCams.filter((id) => !extra.has(id)), ...addedRoomCams, ...arrangedRoomCams, ...addedCamCams])];
    const { items, hidden } = ctx.settings.arrange(camC, defaults,
      (id) => id.startsWith("camera.") && !!ctx.hass.states[id]);
    camRow.hidden = !items.length && !(ctx.editing && hidden.length);
    camRow._sig = JSON.stringify([ctx.settings.cont(camC), ctx.settings.cont(`room:${areaId}`)]);
    for (const id of items) {
      const cell = h("div", { class: "hp-rp-cam", role: "button", tabindex: "0", title: entityName(ctx.hass, id) });
      const vid = liveVideo(ctx, id);
      live.push(vid);
      vid.update?.(ctx.hass);
      cell.append(vid, h("span", { class: "hp-rp-cam-name" }, entityName(ctx.hass, id)));
      cell.addEventListener("click", () => { if (!ctx.editing) ctx.openCamera(id); });
      if (ctx.editing) {
        const minus = h("button", { class: "hp-edit-minus", "aria-label": t("hide") }, icon("mdi:minus"));
        minus.addEventListener("click", (e) => { e.stopPropagation(); ctx.hideItem(camC, id); drawCams(); });
        cell.append(minus);
      }
      camRow.append(cell);
    }
    if (ctx.editing && hidden.length) {
      camRow.append(h("button", { class: "hp-chip", onclick: () => ctx.openHidden(camC, hidden, area.name, drawCams) },
        icon("mdi:eye-off-outline"), t("hidden_n", { n: hidden.length })));
    }
  };
  drawCams();
  // Bringing one back happens in a window of its own, so watch the stored list.
  updaters.push((hs) => {
    const sig = JSON.stringify([ctx.settings.cont(camC), ctx.settings.cont(`room:${areaId}`)]);
    if (sig !== camRow._sig) { camRow._sig = sig; drawCams(); }
    for (const v of live) v.update?.(hs);
  });

  // ---- hero: a temperature ring (target as arc, room temperature as a dot), glowing warm while heating
  const START = 135;
  const SWEEP = 270;
  const R = 50;
  const pt = (deg) => [60 + R * Math.cos((deg * Math.PI) / 180), 60 + R * Math.sin((deg * Math.PI) / 180)];
  const arcD = (from, to) => {
    const [x1, y1] = pt(from);
    const [x2, y2] = pt(to);
    return `M${x1.toFixed(2)} ${y1.toFixed(2)} A${R} ${R} 0 ${to - from > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };
  const ring = svgEl("svg", { viewBox: "0 0 120 120", class: "hp-rp-ring" });
  const gid = `rpg${Math.random().toString(36).slice(2, 7)}`;
  const defs = svgEl("defs");
  const grad = svgEl("linearGradient", { id: gid, x1: 0, y1: 1, x2: 1, y2: 0 });
  grad.append(svgEl("stop", { offset: 0, "stop-color": "#6fb4ff" }), svgEl("stop", { offset: ".55", "stop-color": "#ffc069" }), svgEl("stop", { offset: 1, "stop-color": "#ff7a45" }));
  defs.append(grad);
  const fillArc = svgEl("path", { class: "fill", stroke: `url(#${gid})` });
  const dot = svgEl("circle", { r: 5, class: "dot" });
  ring.append(defs, svgEl("path", { d: arcD(START, START + SWEEP), class: "track" }), fillArc, dot);
  const temp = h("b", { class: "big" });
  const tsub = h("small");
  const dial = h("div", { class: "hp-rp-dial", role: climate ? "button" : null }, ring, h("div", { class: "mid" }, temp, tsub));
  if (climate) dial.addEventListener("click", () => openThermostat(ctx, climate));
  const hum = h("b");
  const humBox = h("div", { class: "hp-rp-fact" }, icon("mdi:water-percent"), h("div", {}, hum, h("small", {}, t("th_humidity"))));
  // The air of the room, next to temperature and humidity (#104). CO₂ and PM2.5 read the same in
  // every language, so they are written out rather than translated.
  const co2 = h("b");
  const co2Box = h("div", { class: "hp-rp-fact" }, icon("mdi:molecule-co2"), h("div", {}, co2, h("small", {}, "CO₂")));
  const pm25 = h("b");
  const pm25Box = h("div", { class: "hp-rp-fact" }, icon("mdi:air-filter"), h("div", {}, pm25, h("small", {}, "PM2.5")));
  // Power for the whole room, picked by hand under Customise (#50): one sensor or several summed, now and today's use
  // from their meters' energy sensors.
  const powerIds = roomPowerIds(hass, ctx.settings.s.roomPower, areaId);
  const pw = h("b");
  const psub = h("small");
  const powerBox = powerIds.length ? h("div", { class: "hp-rp-fact" }, icon("mdi:flash"), h("div", {}, pw, psub)) : null;
  const powerEnergy = roomEnergyIds(hass, powerIds, ctx.settings.s);
  const state = h("div", { class: "hp-rp-fact state" });
  const pills = h("div", { class: "hp-rp-facts" });
  const hero = h("div", { class: `hp-rp-hero2 ${climate ? "" : "noring"}` }, h("i", { class: "glow" }), dial, h("div", { class: "side" }, state, humBox, co2Box, pm25Box, powerBox, pills));
  const minT = climate ? hass.states[climate]?.attributes.min_temp ?? 5 : 15;
  const maxT = climate ? hass.states[climate]?.attributes.max_temp ?? 30 : 28;
  const lo = Math.max(minT, 14);
  const hi = Math.min(maxT, 28);
  const toDeg = (v) => START + ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * SWEEP;
  updaters.push((hs) => {
    const cst = climate && hs.states[climate];
    const tv = num(hs, area.temperature) ?? cst?.attributes.current_temperature ?? null;
    const target = cst && cst.state !== "off" ? cst.attributes.temperature : null;
    fillArc.setAttribute("d", target != null ? arcD(START, Math.max(START + 1, toDeg(target))) : "");
    if (tv != null) { const [x, y] = pt(toDeg(tv)); dot.setAttribute("cx", x); dot.setAttribute("cy", y); }
    dot.style.display = tv != null ? "" : "none";
    const heating = cst && ["heating", "preheating"].includes(cst.attributes.hvac_action);
    hero.classList.toggle("heat", !!heating);
    hero.classList.toggle("cool", cst?.attributes.hvac_action === "cooling");
    tsub.textContent = target != null ? `${t("rp_target")} ${fmt(hs, target, 1)}°` : cst ? t("off") : "";
    state.replaceChildren(icon(heating ? "mdi:fire" : cst?.state === "off" ? "mdi:power" : "mdi:thermostat"),
      h("div", {}, h("b", {}, heating ? t("heating_now") : cst ? (cst.state === "off" ? t("off") : t("th_idle")) : t("rp_no_heating")), h("small", {}, cst ? (climates.length > 1 ? name(climate) : t("rp_tap_ring")) : "")));
  });
  const body = h("div", { class: "hp-rp-body" });

  // ---- big control tiles: light, shades, music, switches (tap = the main action, ⋯ = details below)
  const ctlGrid = h("div", { class: "hp-rp-ctl" });
  // Areas this room opens by default (Customise → Open by default).
  const defaults = ctx.settings.s.roomOpen?.[areaId] || [];
  const placeInline = (el, sec) => {
    const tilesNow = [...ctlGrid.querySelectorAll(":scope > .hp-rp-ct")];
    const i = tilesNow.indexOf(el);
    // Tiles sit in pairs; a wide tile (the last of an odd count) is a row of its own.
    let anchor = el.classList.contains("wide") ? el : tilesNow[Math.min(tilesNow.length - 1, i % 2 === 0 ? i + 1 : i)];
    // Other details already open under this row stay above the new one.
    while (anchor.nextElementSibling?.classList.contains("hp-rp-sec")) anchor = anchor.nextElementSibling;
    anchor.after(sec.el);
    sec.el.classList.add("inline");
  };
  // Tap a tile: its single devices open below it. The small round button in the corner is the quick action.
  const ctlTile = (cls, ic, label, { quickIc, quick, open, detailsKey } = {}) => {
    const icEl = icon(ic);
    const val = h("small");
    const qIc = quickIc ? icon(quickIc) : null;
    const qBtn = quick ? h("button", { class: "quick", "aria-label": label }, qIc) : null;
    const chev = detailsKey ? h("span", { class: "chev" }, icon("mdi:chevron-down")) : null;
    const el = h("div", { class: `hp-rp-ct ${cls}`, role: "button", tabindex: "0", dataset: { sec: detailsKey || "" } },
      h("span", { class: "ic" }, icEl), h("b", {}, label), val, ...(qBtn ? [qBtn] : []), ...(chev ? [chev] : []));
    qBtn?.addEventListener("click", (e) => { e.stopPropagation(); quick(); });
    el.addEventListener("click", () => {
      if (open) return open();
      const sec = sections.find((x) => x.key === detailsKey);
      if (!sec) return;
      const o = !sec.el.classList.contains("open");
      // One open at a time (besides those set to open by default), right under the row of the tapped tile.
      for (const other of sections) {
        if (other === sec || defaults.includes(other.cat) || !other.el.classList.contains("headless") || !other.el.classList.contains("open")) continue;
        other.setOpen(false);
        ctlGrid.querySelector(`.hp-rp-ct[data-sec="${CSS.escape(other.key)}"]`)?.classList.remove("expanded");
      }
      if (o) placeInline(el, sec);
      sec.setOpen(o);
      el.classList.toggle("expanded", o);
      if (o) setTimeout(() => sec.el.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
    });
    ctlGrid.append(el);
    return { el, icEl, val, qIc };
  };
  body.append(ctlGrid);
  // Devices (printer, washer, car …) and power sensors shown as a device (#44) share one two-column
  // grid: "On · 2 kW · for 35 min", a tap opens the device popup.
  //
  // One loop over the stored order, not two. In two loops the machines came first and the power
  // devices after them, whatever order they had been dragged into, so swapping the oven and the
  // fridge left the dishwasher standing where it was (#44).
  const isSpecial = (k) => /^(app|prn|car|pol|bel|hpu|net|bby|wbx):/.test(k);
  const powerDevs = new Set(tiles.filter((id) => powerDeviceOf(ctx, id)));
  const devGrid = h("div", { class: "hp-rp-devgrid" });
  for (const key of arranged) {
    const special = isSpecial(key);
    if (!special && !powerDevs.has(key)) continue;
    const el = special
      ? deviceKeyTile(ctx, key, { container: `room:${areaId}`, variant: "tile" })
      : createTile(ctx, key, { size: 1, areaName: area.name, variant: "tile", container: `room:${areaId}` });
    devGrid.append(el);
    updaters.push((hs) => el.update?.(hs));
  }

  // ---- section helper: one calm row (icon, title, summary, quick control); a tap opens the details below it.
  const sections = [];
  const section = (ic, title, headRight, summary, cat) => {
    const list = h("div", { class: "hp-rp-list" });
    const sum = h("small");
    const chev = icon("mdi:chevron-down");
    const key = `${areaId}:${title}`;
    const head = h("div", { class: "hp-rp-sechead", role: "button", tabindex: "0" },
      h("span", { class: "ic" }, icon(ic)), h("div", { class: "tt" }, h("b", {}, title), sum), headRight || h("span"), h("span", { class: "chev" }, chev));
    const el = h("div", { class: "hp-rp-sec" }, head, list);
    const setOpen = (o) => { el.classList.toggle("open", o); OPEN.set(key, o); };
    head.addEventListener("click", (e) => { if (!e.target.closest(".hp-toggle, .hp-rp-btns, button.hp-round")) setOpen(!el.classList.contains("open")); });
    sections.push({ el, setOpen, key, cat });
    if (summary) updaters.push((hs) => { sum.textContent = summary(hs); });
    body.append(el);
    return list;
  };

  // ---- lights: all on/off + each lamp with switch and dimmer
  if (lights.length || lightGroups.length) {
    const allSw = toggleSwitch(false, () => switchLights(ctx, lights, !lights.some((id) => isOn(ctx.hass.states[id]))));
    const list = section("mdi:lightbulb-group-outline", t("cat_light"), allSw, (hs) => {
      const on = lights.filter((id) => isOn(hs.states[id]));
      return on.length ? `${t("ov_n_of_m", { n: on.length, m: lights.length })} · ${Math.round(on.reduce((a, id) => a + pctOf(hs.states[id]), 0) / on.length)} %` : (lights.length === 1 ? t("off") : t("rp_all_off_n", { n: lights.length }));
    }, "light");
    // Groups added by hand first (A253): one switch for their lamps, outside the count and the all switch.
    for (const id of lightGroups) {
      const sw = toggleSwitch(false, () => { if (confirmFirst(ctx, id)) ctx.hass.callService("light", "toggle", { entity_id: id }); });
      const pct = h("small");
      const row = h("div", { class: "hp-rp-row group" }, h("span", { class: "ic" }, icon("mdi:lightbulb-group-outline")),
        h("button", { class: "txt" }, h("b", {}, name(id)), pct), sw);
      row.querySelector(".txt").addEventListener("click", () => ctx.openDetails(id));
      list.append(row);
      updaters.push((hs) => {
        const on = isOn(hs.states[id]);
        row.classList.toggle("on", on);
        sw.classList.toggle("on", on);
        pct.textContent = t("rp_group_n", { n: (hs.states[id]?.attributes?.entity_id || []).length });
      });
    }
    for (const id of lights) {
      const ic = icon("mdi:lightbulb");
      const icBox = h("span", { class: "ic" }, ic);
      const pct = h("small");
      const sw = toggleSwitch(false, () => { if (confirmFirst(ctx, id)) ctx.hass.callService("light", "toggle", { entity_id: id }); });
      const bar = dimmable(hass.states[id]) ? slider({ value: 0, cls: "hp-ov-bri", label: t("brightness"), onChange: (v) => {
        // Pulled to 0 it switches off, so a lamp set to ask first asks here as well.
        if (v <= 0 && isOn(ctx.hass.states[id]) && !confirmFirst(ctx, id)) return bar.update(pctOf(ctx.hass.states[id]));
        ctx.hass.callService("light", v <= 0 ? "turn_off" : "turn_on", { entity_id: id, ...(v > 0 ? { brightness_pct: v } : {}) });
      } }) : null;
      const row = h("div", { class: "hp-rp-row" }, icBox, h("button", { class: "txt" }, h("b", {}, name(id)), pct), sw, ...(bar ? [bar] : []));
      row.querySelector(".txt").addEventListener("click", () => ctx.openDetails(id));
      list.append(row);
      updaters.push((hs) => {
        const st = hs.states[id];
        const on = isOn(st);
        row.classList.toggle("on", on);
        sw.classList.toggle("on", on);
        const col = on ? lightColor(st) : null;
        icBox.style.background = col || "";
        icBox.style.boxShadow = col ? `0 0 14px ${col}` : "";
        ic.icon = on ? "mdi:lightbulb-on" : "mdi:lightbulb-outline";
        pct.textContent = withSince(ctx, id, st?.state === "unavailable" ? t("unavailable") : on ? (st.attributes.brightness != null ? `${pctOf(st)} %` : t("on")) : t("off"), st, since);
        bar?.update(pctOf(st));
        if (bar) bar.hidden = !on;
      });
    }
    updaters.push((hs) => allSw.classList.toggle("on", lights.some((id) => isOn(hs.states[id]))));
  }

  // ---- shades: each one in a slim line (all together: the wide tile's slider)
  let shadeSetTo = null;
  if (shades.length) {
    const call = (svc, ids, data = {}) => ctx.hass.callService("cover", svc, { entity_id: ids, ...data });
    const ctl = (ids) => {
      const up = h("button", { class: "hp-round small", "aria-label": t("shades_open") }, icon("mdi:arrow-up"));
      const stop = h("button", { class: "hp-round small", "aria-label": "Stop" }, icon("mdi:stop"));
      const down = h("button", { class: "hp-round small", "aria-label": t("shades_closed") }, icon("mdi:arrow-down"));
      up.addEventListener("click", () => call("open_cover", ids));
      stop.addEventListener("click", () => call("stop_cover", ids));
      down.addEventListener("click", () => call("close_cover", ids));
      return h("div", { class: "hp-rp-btns" }, up, stop, down);
    };
    const list = section("mdi:blinds-horizontal", t("shades"), ctl(shades), (hs) => {
      const avg = Math.round(shades.reduce((a, id) => a + posOf(hs.states[id]), 0) / shades.length);
      const moving = shades.some((id) => ["opening", "closing"].includes(hs.states[id]?.state));
      return (moving ? t("shades_moving") : avg <= 0 ? t("ov_closed_short") : avg >= 100 ? t("ov_open_short") : t("open_pct", { n: avg })) + (shades.length > 1 ? ` · ${t("rp_n_shades", { n: shades.length })}` : "");
    }, "shades");
    // Expanded: one slim line per shade (small window, name, a slider to drag, up/down; Stop while moving).
    // With several shades a first line in the same shape moves all of them together.
    const shName = (id) => name(id).replace(/^(shade|rollladen|rolladen|rollo|jalousie|blind)\s+/i, "");
    const stateText = (sts, p) => {
      const moving = sts.find((st) => ["opening", "closing"].includes(st?.state))?.state;
      return moving === "opening" ? t("opening") : moving === "closing" ? t("closing")
        : sts.some((st) => !st || st.state === "unavailable") ? t("unavailable")
        : p <= 0 ? t("ov_closed_short") : p >= 100 ? t("ov_open_short") : `${p} %`;
    };
    const canPos = (id) => canPosition(hass, id);
    const shBtn = (ic, label, fn, cls = "") => {
      const b = h("button", { class: `hp-rp-shbtn ${cls}`, "aria-label": label }, icon(ic));
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    const setTo = (ids, v) => shadeCalls(ctx.hass, ids, v).forEach(([svc, list, data]) => call(svc, list, data));
    const shRow = (ids, label, all = false) => {
      const sl = h("i", { class: "sl" });
      const win = h("span", { class: "win" }, sl);
      const val = h("small");
      const title = h("button", { class: "txt" }, h("b", {}, label), val);
      if (!all) title.addEventListener("click", () => ctx.openDetails(ids[0]));
      const upB = shBtn("mdi:arrow-up", t("rp_sh_up"), () => call("open_cover", ids));
      const stopB = shBtn("mdi:stop", "Stop", () => call("stop_cover", ids), "stop");
      const downB = shBtn("mdi:arrow-down", t("rp_sh_down"), () => call("close_cover", ids));
      const pos = slider({ value: 0, cls: "hp-rp-shpos", label, step: 5,
        onInput: (v) => { val.textContent = `${v} %`; sl.style.height = `${100 - v}%`; },
        onChange: (v) => setTo(ids, v) });
      const hasPos = ids.some(canPos);
      const row = h("div", { class: `hp-rp-shrow ${all ? "all" : ""} ${hasPos ? "" : "nopos"}` },
        win, title, ...(hasPos ? [pos] : []), h("div", { class: "rbtns" }, upB, stopB, downB));
      list.append(row);
      updaters.push((hs) => {
        const sts = ids.map((id) => hs.states[id]);
        const p = Math.round(sts.reduce((x, st) => x + posOf(st), 0) / ids.length);
        const moving = sts.some((st) => ["opening", "closing"].includes(st?.state));
        row.classList.toggle("moving", moving);
        row.classList.toggle("on", p > 0);
        upB.classList.toggle("active", !moving && sts.every((st) => posOf(st) >= 100));
        downB.classList.toggle("active", !moving && sts.every((st) => posOf(st) <= 0));
        if (pos.isDragging()) return;
        sl.style.height = `${100 - p}%`;
        val.textContent = stateText(sts, p);
        pos.update(p);
      });
    };
    // (All shades together: the slider in the wide Shades tile above.)
    shadeSetTo = setTo;
    for (const id of shades) shRow([id], shName(id));
  }

  // ---- gates, switches, sockets, fans
  const other = [...switches];
  if (other.length) {
    const list = section("mdi:power-socket-de", t("rp_more"), "", (hs) => {
      const on = other.filter((id) => (domainOf(id) === "cover" ? hs.states[id]?.state !== "closed" : isOn(hs.states[id]))).length;
      return on ? t("rp_n_on", { n: on, m: other.length }) : (other.length === 1 ? t("off") : t("rp_all_off_n", { n: other.length }));
    }, "switch");
    for (const id of other) {
      const d = domainOf(id);
      const ic = icon(entityIcon(hass, hass.states[id]));
      const sub = h("small");
      const right = d === "cover" ? h("button", { class: "hp-chip" }, t("rp_open_close")) : toggleSwitch(false, () => { if (confirmFirst(ctx, id)) ctx.hass.callService(d === "input_boolean" ? "input_boolean" : d, "toggle", { entity_id: id }); });
      if (d === "cover") right.addEventListener("click", () => ctx.openDetails(id));
      const row = h("div", { class: "hp-rp-row" }, h("span", { class: "ic" }, ic), h("button", { class: "txt" }, h("b", {}, name(id)), sub), right);
      row.querySelector(".txt").addEventListener("click", () => ctx.openDetails(id));
      list.append(row);
      updaters.push((hs) => {
        const st = hs.states[id];
        const on = d === "cover" ? st?.state !== "closed" : isOn(st);
        row.classList.toggle("on", on);
        if (d !== "cover") right.classList.toggle("on", on);
        sub.textContent = withSince(ctx, id, fmtState(hs, st) || st?.state || "", st, since);
        ic.icon = entityIcon(hs, st);
      });
    }
  }

  // ---- everything else the room page shows (vacuum, valves, locks, sensors …) as its normal tiles
  const known = new Set([...lights, ...lightGroups, ...shades, ...covers, ...switches, ...locks, ...players, ...powerDevs, ...(climate ? [climate] : [])]);
  // The room's own temperature is already the big number on top.
  const rest = tiles.filter((id) => !known.has(id) && domainOf(id) !== "climate" && domainOf(id) !== "camera" && id !== area.temperature);
  if (rest.length) {
    const list = section("mdi:dots-grid", t("rp_other"), "", () => t("rp_n_items", { n: rest.length }), "other");
    for (const id of rest) {
      const el = createTile(ctx, id, { size: 1, areaName: area.name, variant: "row", container: `room:${areaId}` });
      list.append(el);
      updaters.push((hs) => el.update?.(hs));
    }
  }

  // ---- music
  if (players.length) {
    const list = section("mdi:music", t("rp_music"), "", (hs) => {
      const p = players.find((id) => hs.states[id]?.state === "playing");
      return p ? [hs.states[p].attributes.media_title, hs.states[p].attributes.friendly_name].filter(Boolean).join(" · ") : (players.length === 1 ? t("rp_quiet") : t("rp_n_players", { n: players.length }));
    }, "music");
    for (const id of players) {
      const art = h("div", { class: "art" });
      const title = h("b");
      const sub = h("small");
      const play = h("button", { class: "play" }, icon("mdi:play"));
      const vol = slider({ value: 0, cls: "hp-rp-vol", label: t("volume"), onChange: (v) => ctx.hass.callService("media_player", "volume_set", { entity_id: id, volume_level: v / 100 }) });
      const card = h("div", { class: "hp-rp-media" }, art, h("button", { class: "txt" }, title, sub), play, vol);
      card.querySelector(".txt").addEventListener("click", () => ctx.openPlayer(id));
      play.addEventListener("click", () => {
        const st = ctx.hass.states[id];
        ctx.hass.callService("media_player", st?.state === "off" || st?.state === "standby" ? "turn_on" : "media_play_pause", { entity_id: id });
      });
      list.append(card);
      updaters.push((hs) => {
        const st = hs.states[id];
        const a = st?.attributes || {};
        const active = st?.state === "playing" || st?.state === "paused";
        const pic = a.entity_picture_local || a.entity_picture;
        art.style.backgroundImage = active && pic ? `url("${pic}")` : "";
        title.textContent = active ? a.media_title || name(id) : name(id);
        sub.textContent = active ? [a.media_artist, name(id)].filter(Boolean).join(" · ") : fmtState(hs, st) || "";
        play.firstChild.icon = st?.state === "playing" ? "mdi:pause" : st?.state === "off" ? "mdi:power" : "mdi:play";
        vol.update(Math.round((a.volume_level ?? 0) * 100));
        vol.hidden = a.volume_level == null;
        card.classList.toggle("on", st?.state === "playing");
      });
    }
  }

  // ---- scenes
  const scenes = area.scenes.map((id) => {
    const b = h("button", { class: "hp-chip" }, ctx.hass.states[id]?.attributes.friendly_name?.replace(new RegExp(`^${area.name}\\s*`, "i"), "") || id);
    b.addEventListener("click", () => { ctx.hass.callService(domainOf(id) === "script" ? "script" : "scene", "turn_on", { entity_id: id }); b.classList.add("active"); setTimeout(() => b.classList.remove("active"), 800); });
    return b;
  });
  // ---- control tiles (built once the sections exist, so ⋯ can open them)
  const secKey = (title) => `${areaId}:${title}`;
  if (lights.length) {
    const c = ctlTile("light", "mdi:lightbulb-group", t("cat_light"), { quickIc: "mdi:power", detailsKey: secKey(t("cat_light")),
      quick: () => switchLights(ctx, lights, !lights.some((id) => isOn(ctx.hass.states[id]))) });
    updaters.push((hs) => {
      const on = lights.filter((id) => isOn(hs.states[id]));
      const avg = on.length ? Math.round(on.reduce((a, id) => a + pctOf(hs.states[id]), 0) / on.length) : 0;
      c.el.classList.toggle("on", on.length > 0);
      c.el.style.setProperty("--lc", on.length ? lightColor(hs.states[on[0]]) || "#ffc46e" : "transparent");
      c.el.style.setProperty("--lv", String(avg / 100));
      const timer = on.length ? groupTimerText(ctx, on) : "";
      c.val.textContent = on.length ? `${on.length}/${lights.length} · ${timer || `${avg} %`}` : t("off");
      c.icEl.icon = on.length ? "mdi:lightbulb-group" : "mdi:lightbulb-group-outline";
    });
  }
  let shadeTile = null;
  if (shades.length) {
    const c = ctlTile("shades", "mdi:blinds-horizontal", t("shades"), { quickIc: "mdi:arrow-up-down", detailsKey: secKey(t("shades")),
      quick: () => {
        const anyOpen = shades.some((id) => posOf(ctx.hass.states[id]) > 5);
        ctx.hass.callService("cover", anyOpen ? "close_cover" : "open_cover", { entity_id: shades });
      } });
    const slats = h("i", { class: "slats" });
    c.el.prepend(slats);
    // The tile runs across the whole row with a slider that sets all shades of the room at once.
    c.el.classList.add("wide", "fixed");
    const allPos = slider({ value: 0, cls: "hp-rp-ctpos", label: t("all_shades_n", { n: shades.length }), step: 5,
      onInput: (v) => { c.val.textContent = `${v} %`; slats.style.height = `${100 - v}%`; },
      onChange: (v) => shadeSetTo?.(shades, v) });
    c.el.append(allPos);
    shadeTile = c.el;
    updaters.push((hs) => {
      const avg = Math.round(shades.reduce((a, id) => a + posOf(hs.states[id]), 0) / shades.length);
      if (allPos.isDragging()) return;
      allPos.update(avg);
      slats.style.height = `${100 - avg}%`;
      c.el.classList.toggle("on", avg > 5);
      c.val.textContent = avg <= 5 ? t("ov_closed_short") : avg >= 100 ? t("ov_open_short") : `${avg} %`;
      c.icEl.icon = avg <= 5 ? "mdi:blinds-horizontal-closed" : "mdi:blinds-horizontal";
      c.qIc.icon = avg > 5 ? "mdi:arrow-down" : "mdi:arrow-up";
    });
  }
  if (players.length) {
    const cur = () => players.find((id) => ctx.hass.states[id]?.state === "playing") || players[0];
    const c = ctlTile("music", "mdi:music", t("rp_music"), { quickIc: "mdi:play", detailsKey: secKey(t("rp_music")),
      quick: () => {
        const st = ctx.hass.states[cur()];
        ctx.hass.callService("media_player", st?.state === "off" || st?.state === "standby" ? "turn_on" : "media_play_pause", { entity_id: cur() });
      } });
    updaters.push((hs) => {
      const st = hs.states[cur()];
      const a = st?.attributes || {};
      const playing = st?.state === "playing";
      const pic = (playing || st?.state === "paused") && (a.entity_picture_local || a.entity_picture);
      c.el.style.backgroundImage = pic ? `linear-gradient(180deg, rgba(20,14,24,.25), rgba(20,14,24,.85)), url("${pic}")` : "";
      c.el.classList.toggle("on", playing);
      c.el.classList.toggle("art", !!pic);
      c.val.textContent = playing || st?.state === "paused" ? a.media_title || name(cur()) : t("rp_quiet");
      c.icEl.icon = "mdi:music";
      c.qIc.icon = playing ? "mdi:pause" : "mdi:play";
    });
  }
  const others = [...switches];
  if (others.length) {
    const c = ctlTile("switch", "mdi:power-socket-de", t("rp_switches"), { detailsKey: secKey(t("rp_more")) });
    updaters.push((hs) => {
      const on = others.filter((id) => (domainOf(id) === "cover" ? hs.states[id]?.state !== "closed" : isOn(hs.states[id]))).length;
      c.el.classList.toggle("on", on > 0);
      const timer = on ? groupTimerText(ctx, others) : "";
      c.val.textContent = on ? (timer ? `${on}/${others.length} · ${timer}` : t("rp_n_on", { n: on, m: others.length })) : t("off");
    });
  }
  // Gates, garage doors and motorized windows: the door (or pane) moves in the tile, a tap opens the gate
  // popup (camera, two-tap open), or the cover's own controls for a window.
  for (const id of covers) {
    const win = hass.states[id]?.attributes.device_class === "window";
    const garage = hass.states[id]?.attributes.device_class === "garage" && !/gate|tor\b|einfahrt|entry/i.test(`${id} ${hass.states[id]?.attributes.friendly_name}`);
    const [shut, opened] = win ? ["mdi:window-closed-variant", "mdi:window-open-variant"] : garage ? ["mdi:garage-variant", "mdi:garage-open-variant"] : ["mdi:gate", "mdi:gate-open"];
    const c = ctlTile(`gate ${win ? "window" : garage ? "garage" : "fence"}`, shut, name(id).replace(/^(hörmann|hormann)\s+/i, ""), { open: () => (isGate(ctx.hass, id) ? openGate(ctx, id) : ctx.openDetails(id)) });
    const door = h("i", { class: "door" });
    c.el.prepend(door);
    updaters.push((hs) => {
      const st = hs.states[id];
      const p = st?.attributes.current_position ?? (st?.state === "closed" ? 0 : st?.state === "open" ? 100 : 50);
      const moving = st?.state === "opening" || st?.state === "closing";
      c.el.style.setProperty("--open", String(p / 100));
      c.el.classList.toggle("on", st?.state !== "closed");
      c.el.classList.toggle("moving", moving);
      // A window that closes on a timer says so ("Open · closes in 2 h"), as its tile did before it got this one.
      c.val.textContent = moving ? (fmtState(hs, st) || st.state)
        : st ? (win && ctx.timers?.at(id) ? withTimer(ctx, id, fmtState(hs, st) || st.state) : `${fmtState(hs, st) || st.state} · ${since(st.last_changed)}`) : "–";
      c.icEl.icon = st?.state === "closed" ? shut : opened;
    });
  }
  // Locks: green when locked, red when not; a tap asks before it changes anything.
  for (const id of locks) {
    const c = ctlTile("lock", "mdi:lock", name(id), { open: () => ctx.openDetails(id) });
    updaters.push((hs) => {
      const st = hs.states[id];
      const locked = st?.state === "locked";
      c.el.classList.toggle("on", !!st && !locked);
      // Its own class, not the bare `locked`: that one is for a setting an admin has locked down
      // and it greys the tile out and swallows every tap, so a shut lock could not be opened (#121).
      c.el.classList.toggle("is-locked", locked);
      c.val.textContent = st ? `${fmtState(hs, st) || st.state} · ${since(st.last_changed)}` : "–";
      c.icEl.icon = locked ? "mdi:lock" : st?.state === "jammed" ? "mdi:lock-alert" : "mdi:lock-open-variant";
    });
  }
  for (const { id, heat, named } of acs) {
    const c = ctlTile("ac", heat ? "mdi:radiator" : "mdi:air-conditioner", named ? name(id) : t("rp_ac"), { quickIc: "mdi:power", quick: () => tapAction(ctx, id), open: () => openThermostat(ctx, id) });
    updaters.push((hs) => {
      const st = hs.states[id];
      const a = st?.attributes || {};
      const on = st && st.state !== "off" && st.state !== "unavailable";
      c.el.classList.toggle("on", !!on);
      c.el.dataset.mode = on ? st.state : "";
      c.val.textContent = !st || st.state === "unavailable" ? t("unavailable") : on ? `${fmtState(hs, st) || st.state}${a.temperature != null ? ` · ${fmt(hs, a.temperature, 1)}°` : ""}` : t("off");
      c.icEl.icon = heat ? (on ? "mdi:radiator" : "mdi:radiator-off")
        : st?.state === "cool" ? "mdi:snowflake" : st?.state === "heat" ? "mdi:fire" : st?.state === "dry" ? "mdi:water-percent" : st?.state === "fan_only" ? "mdi:fan" : "mdi:air-conditioner";
    });
  }
  ctlGrid.hidden = !ctlGrid.childElementCount;
  // The wide Shades tile goes below the pairs; of the others an odd last one also runs across.
  if (shadeTile) ctlGrid.append(shadeTile);
  const paired = [...ctlGrid.children].filter((el) => !el.classList.contains("fixed"));
  ctlGrid.classList.toggle("odd", paired.length % 2 === 1);
  if (paired.length % 2 === 1) paired[paired.length - 1].classList.add("wide");
  // With two columns on the iPhone Duo (A200) the tiles sit side by side; a last one without a partner still runs across.
  const allTiles = [...ctlGrid.children];
  if (allTiles.length % 2 === 1) allTiles[allTiles.length - 1].classList.add("solo");
  // Sections that have a tile lose their own header: the tile's ⋯ opens them.
  const tiled = new Set([...ctlGrid.children].map((el) => el.dataset.sec));
  for (const sec of sections) if (tiled.has(sec.key)) sec.el.classList.add("headless");
  if (devGrid.childElementCount) ctlGrid.after(devGrid);
  if (scenes.length) body.append(h("div", { class: "hp-rp-scenes" }, ...scenes));
  // the detail sections go below the tiles and devices, closed
  for (const sec of sections) body.append(sec.el);

  for (const sec of sections) {
    const tile = ctlGrid.querySelector(`.hp-rp-ct[data-sec="${CSS.escape(sec.key)}"]`);
    const open = defaults.includes(sec.cat);
    if (open && tile) { placeInline(tile, sec); tile.classList.add("expanded"); }
    sec.setOpen(open || (!tile && OPEN.get(sec.key) === true));
  }

  // Customise: show, hide and add the room's devices right here (the room page may be switched off).
  const goRoom = h("button", { class: "hp-btn ghost" }, icon("mdi:pencil-outline"), h("span", {}, t("rp_customise")));
  const cats = sections.map((x) => ({ cat: x.cat, label: x.key.slice(areaId.length + 1) }));
  goRoom.addEventListener("click", () => openRoomEdit(ctx, areaId, cats, () => { sheet.close(); setTimeout(() => openRoomPopup(ctx, areaId), 250); }));
  sheet.body.append(hero, camRow, body, h("div", { class: "hp-sheet-actions hp-app-foot" }, goRoom));

  // "Motion now" or "empty for 2 h" (since the last sensor went quiet).
  const motionFact = (hs) => {
    const p = showPresence ? roomPresence(hs, area, trackedOf(ctx), camerasOf(ctx), presenceSkip(ctx, area.id)) : null;
    if (!p) return null;
    const [ic, word] = PRESENCE_LOOK[p.kind] || PRESENCE_LOOK.person;
    return h("div", { class: `hp-rp-fact ${p.on ? "live" : ""}` }, icon(p.on ? ic : "mdi:account-off-outline"),
      h("div", {}, h("b", {}, p.on ? t(word) : t("rp_motion_empty", { t: since(p.since) })), h("small", {}, t("rp_motion"))));
  };
  const update = (hs) => {
    const tv = num(hs, area.temperature) ?? (climate ? hs.states[climate]?.attributes.current_temperature : null);
    temp.textContent = tv != null ? `${fmt(hs, tv, 1)}°` : "–";
    // No temperature and no heating (a room shown for its power or humidity): no empty dial.
    dial.hidden = tv == null && !climate;
    const hv = num(hs, humidity);
    hum.textContent = hv != null ? `${Math.round(hv)} %` : "";
    humBox.hidden = hv == null;
    const cv = num(hs, area.co2);
    co2.textContent = cv != null ? `${Math.round(cv)} ppm` : "";
    co2Box.hidden = cv == null;
    co2Box.classList.toggle("warn", cv != null && cv >= airLimits(ctx.settings?.s).co2);
    const pv = num(hs, area.pm25);
    pm25.textContent = pv != null ? `${Math.round(pv)} µg/m³` : "";
    pm25Box.hidden = pv == null;
    pm25Box.classList.toggle("warn", pv != null && pv >= airLimits(ctx.settings?.s).pm25);
    if (powerBox) {
      const p = roomPowerText(hs, powerIds, roomTodayKwh(hs, powerEnergy, () => update(ctx.hass)));
      if (pw.textContent !== p.value) pw.textContent = p.value;
      if (psub.textContent !== p.sub) psub.textContent = p.sub;
    }
    const lit = lights.filter((id) => isOn(hs.states[id]));
    hero.style.setProperty("--glow", lit.length ? lightColor(hs.states[lit[0]]) || "#ffc46e" : "rgba(120,140,220,.5)");
    const doorFact = (st) => {
      const open = doorsOpen(st, doors);
      const txt = open ? t("th_n_open", { n: open }) : t(doors.length === 1 ? "rp_door_closed" : "rp_doors_closed");
      return h("div", { class: `hp-rp-fact ${open ? "warn" : ""}` }, icon(open ? "mdi:door-open" : "mdi:door-closed"),
        h("div", {}, h("b", {}, txt), h("small", {}, t("th_doors"))));
    };
    const ajar = windows.map((id) => windowState(hs, id)).filter(windowAjar);
    const openWin = ajar.length;
    const tiltWin = ajar.filter((w) => w === "tilted").length;
    // "2 open, 1 tilted", and the tilted icon while that is all there is (#95).
    const winTxt = !openWin ? t("rp_windows_closed")
      : tiltWin === openWin ? t("n_tilted", { n: tiltWin })
      : tiltWin ? t("n_open_tilted", { n: openWin - tiltWin, k: tiltWin }) : t("th_n_open", { n: openWin });
    pills.replaceChildren(...(windows.length ? [h("div", { class: `hp-rp-fact ${openWin ? "warn" : ""} ${openWin && tiltWin === openWin ? "tilt" : ""}` },
      icon(windowIcon(!openWin ? "closed" : tiltWin === openWin ? "tilted" : "open")),
      h("div", {}, h("b", {}, winTxt), h("small", {}, t("th_windows"))))] : []),
      ...(doors.length ? [doorFact(hs)] : []),
      ...(motionFact(hs) ? [motionFact(hs)] : []));
    // A room without temperature, humidity or heating (a utility room) skips the top card.
    hero.hidden = tv == null && hv == null && !climate && !pills.childElementCount && !powerBox;
    updaters.forEach((u) => u(hs));
  };
  update(hass);
  sheet.updaters.push(update);
}

/** Show, hide and add devices of a room; closing it rebuilds the room popup. */
/**
 * The room's full order after sorting only some of its entries: the sorted ones take the places the
 * sortable entries had, separators and machine parts stay where they were.
 */
export function mergeOrder(all, sortableKeys, dropped) {
  const set = new Set(sortableKeys);
  const next = dropped.filter((k) => set.has(k));
  const rest = sortableKeys.filter((k) => !next.includes(k));
  const queue = [...next, ...rest];
  return all.map((k) => (set.has(k) ? queue.shift() : k));
}

function openRoomEdit(ctx, areaId, cats, onDone) {
  const hass = ctx.hass;
  const area = ctx.model.areaById.get(areaId);
  const C = `room:${areaId}`;
  const camC = `room:${areaId}:cams`;
  const SPECIAL = /^(app|prn|car|pol|bel|hpu|net|bby|wbx):/;
  const snap = () => JSON.stringify([ctx.settings.cont(C), ctx.settings.cont(camC), ctx.settings.cont(`room:${areaId}:pres`), ctx.settings.s.roomOpen?.[areaId], ctx.settings.s.roomPower?.[areaId], ctx.settings.s.roomClimate?.[areaId]]);
  const initialSnap = snap();
  let changed = false;
  const sheet = openSheet(ctx, { title: t("rp_customise"), subtitle: area.name, cls: "qsheet ov-room-edit", onClose: () => { if (changed || snap() !== initialSnap) onDone(); } });
  const list = h("div", { class: "hp-qlist" });
  // Cameras of the room, and what its presence badge listens to: both are lists of entities that
  // are either in or out, so both are drawn the same way (A209).
  const eyeList = (box, container, rows) => {
    const draw2 = () => {
      box.replaceChildren();
      const hidden = new Set(ctx.settings.cont(container).hidden || []);
      for (const r of rows) {
        // A group counts as shown while any of its entities is; switching it off takes all of them.
        const shown = r.ids.some((id) => !hidden.has(id));
        const eye = h("button", { class: `hp-round small hp-eye ${shown ? "on" : ""}`, "aria-label": shown ? t("hide") : t("show") },
          icon(shown ? "mdi:eye-outline" : "mdi:eye-off-outline"));
        eye.addEventListener("click", () => {
          changed = true;
          for (const id of r.ids) {
            if (shown) ctx.settings.hide(container, id);
            else ctx.settings.unhide(container, id);
          }
          setTimeout(draw2, 50);
        });
        box.append(h("div", { class: `hp-qrow ${shown ? "" : "off"}` }, h("span", { class: "hp-qrow-ic" }, icon(r.icon)),
          h("div", { class: "hp-qrow-text" }, h("b", {}, r.name), h("small", {}, r.sub || "")), eye));
      }
    };
    draw2();
  };

  /**
   * One row per device. A camera's detections (person, car, dog, cat, "all", motion) belong
   * together: they are the same eye looking at the same place, and they are chosen together.
   */
  const byDevice = (ids, ic) => {
    const groups = new Map();
    for (const id of ids) {
      const key = ctx.hass.entities?.[id]?.device_id || id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(id);
    }
    return [...groups.entries()].map(([key, list]) => {
      const dev = ctx.hass.devices?.[key];
      // The device's name, not the entity's: in a room's window the room's name is cut from the
      // front of an entity name, and "Car occupancy" three times over tells nobody anything.
      const name = dev?.name_by_user || dev?.name || entityName(ctx.hass, list[0]);
      const sub = list.length > 1 ? list.map((id) => entityName(ctx.hass, id, name)).join(" \u00b7 ") : "";
      return { ids: list, name, icon: ic, sub: sub.length > 70 ? `${sub.slice(0, 69)}\u2026` : sub };
    });
  };
  const camBox = h("div", { class: "hp-qlist" });
  const getCamIds = () => [...new Set([
    ...areaCameraIds(ctx, area),
    ...(ctx.settings.cont(C).added || []),
    ...(ctx.settings.cont(camC).added || [])
  ])].filter((id) => id.startsWith("camera.") && ctx.hass.states[id]);
  const camLabel = h("div", { class: "hp-label hp-ov-label" }, t("cameras"));
  const camHint = h("p", { class: "hp-muted small" }, t("rp_cams_hint"));
  const addCamRow = h("div", { class: "hp-qrow", role: "button" },
    h("span", { class: "hp-qrow-ic" }, icon("mdi:plus")),
    h("div", { class: "hp-qrow-text" }, h("b", {}, t("cameras")), h("small", {}, t("add_devices"))),
    icon("mdi:chevron-right"));
  const drawCamsEdit = () => {
    const ids = getCamIds();
    if (ids.length) {
      eyeList(camBox, camC, ids.map((id) => ({ ids: [id], name: entityName(ctx.hass, id), icon: "mdi:cctv", sub: "" })));
      camBox.append(addCamRow);
    } else {
      camBox.replaceChildren(addCamRow);
    }
  };
  addCamRow.addEventListener("click", () => {
    roomCamDialog(ctx, areaId, camC, () => {
      changed = true;
      setTimeout(drawCamsEdit, 50);
    });
  });
  drawCamsEdit();
  const presBox = h("div", { class: "hp-qlist" });
  const presIds = presenceSources(ctx.hass, area);
  const presRows = byDevice(presIds, "mdi:account-eye-outline");
  if (presRows.length > 1) eyeList(presBox, `room:${areaId}:pres`, presRows);

  const label = (key) => {
    if (SPECIAL.test(key)) {
      const i = deviceKeyInfo(ctx, key);
      return { ic: i.icon, name: i.name, sub: i.sub || "" };
    }
    const st = hass.states[key];
    return { ic: entityIcon(hass, st), name: entityName(hass, key, area.name), sub: fmtState(hass, st) || st?.state || "" };
  };
  const draw = () => {
    const added = new Set(ctx.settings.cont(C).added || []);
    const parts = new Set([...machineParts(ctx)].filter((k) => !added.has(k)));
    const exists = (k) => !!hass.states[k] || SPECIAL.test(k);
    const { items, hidden } = ctx.settings.arrange(C, roomItems(ctx, area), exists);
    const row = (key, shown) => {
      const l = label(key);
      const eye = h("button", { class: `hp-round small hp-eye ${shown ? "on" : ""}`, "aria-label": shown ? t("hide") : t("show") }, icon(shown ? "mdi:eye-outline" : "mdi:eye-off-outline"));
      eye.addEventListener("click", () => {
        changed = true;
        if (shown) ctx.settings.hide(C, key);
        else ctx.settings.unhide(C, key);
        setTimeout(draw, 50);
      });
      // Shown lights can be left out of the counts, shown measuring sockets set to meter only, as in edit mode.
      const kind = shown ? editToggle(ctx, key) : null;
      const again = () => { changed = true; setTimeout(draw, 50); };
      const chip = kind ? editChip(ctx, key, kind, area.name, again) : null;
      // "Tap switches" is a choice of its own, so it sits next to that chip rather than replacing it (#97).
      const tapC = shown && canTapSwitch(ctx, key) ? editChip(ctx, key, "tap", area.name, again) : null;
      // And whether it asks before switching (#115).
      const askC = shown && canAskBeforeSwitch(ctx, key) ? editChip(ctx, key, "confirm", area.name, again) : null;
      // Shown rows get a handle: drag them into order, like on the room page (#44).
      return h("div", { class: `hp-qrow ${shown ? "" : "off"}`, dataset: shown ? { key } : {} }, shown ? h("span", { class: "hp-handle" }, icon("mdi:drag")) : null,
        h("span", { class: "hp-qrow-ic" }, icon(l.ic)),
        // The chips go on a line of their own below the name, so the name keeps the width (A241, #165).
        h("div", { class: "hp-qrow-text" }, h("b", { title: l.name }, l.name), h("small", {}, l.sub),
          chip || tapC || askC ? h("div", { class: "hp-qrow-chips" }, chip, tapC, askC) : null), eye);
    };
    const visible = items.filter((k) => !parts.has(k) && !k.startsWith("sep:") && !k.startsWith("camera."));
    const shownBox = h("div", { class: "hp-qlist-sort editing" }, ...visible.map((k) => row(k, true)));
    sortable(shownBox, { handle: ".hp-handle", axis: "y", onDrop: (keys) => {
      changed = true;
      ctx.settings.setOrder(C, mergeOrder(items, visible, keys));
    } });
    list.replaceChildren(
      h("div", { class: "hp-label hp-ov-label" }, t("rp_shown"), h("span", { class: "hp-count" }, String(visible.length))),
      shownBox,
      ...(hidden.filter((k) => !k.startsWith("camera.")).length ? [h("div", { class: "hp-label hp-ov-label" }, t("rp_hidden"), h("span", { class: "hp-count" }, String(hidden.filter((k) => !k.startsWith("camera.")).length))), ...hidden.filter((k) => !k.startsWith("camera.")).map((k) => row(k, false))] : []));
  };
  const add = h("button", { class: "hp-btn primary" }, icon("mdi:plus"), h("span", {}, t("add_devices")));
  add.addEventListener("click", () => { changed = true; ctx.openAdd(C, roomItems(ctx, area)); });
  const done = h("button", { class: "hp-btn ghost" }, icon("mdi:check"), h("span", {}, t("done")));
  done.addEventListener("click", () => sheet.close());
  // Which areas this room opens by default.
  const openBox = h("div", { class: "hp-qlist" });
  const drawOpen = () => {
    const cur = ctx.settings.s.roomOpen?.[areaId] || [];
    openBox.replaceChildren(...cats.map(({ cat, label }) => h("div", { class: "hp-qrow" }, h("div", { class: "hp-qrow-text" }, h("b", {}, label)),
      toggleSwitch(cur.includes(cat), () => {
        changed = true;
        ctx.settings.update((x) => {
          const all = { ...(x.roomOpen || {}) };
          const set = new Set(all[areaId] || []);
          if (set.has(cat)) set.delete(cat);
          else set.add(cat);
          all[areaId] = [...set];
          x.roomOpen = all;
        });
        setTimeout(drawOpen, 50);
      }))));
  };
  drawOpen();
  // Power at the top of the popup: power sensors for the whole room, picked by hand and summed (#50).
  const powerBox = h("div", { class: "hp-qlist" });
  const drawPower = () => {
    const ids = roomPowerIds(ctx.hass, ctx.settings.s.roomPower, areaId);
    const pick = () => roomPowerDialog(ctx, areaId, () => { changed = true; setTimeout(drawPower, 50); });
    const sensorRow = (id) => {
      const st = ctx.hass.states[id];
      const eId = energyForPower(ctx.hass, id, ctx.settings.s);
      const kwh = h("button", { class: "hp-round small", "aria-label": t("rp_energy_pick") }, icon("mdi:counter"));
      kwh.addEventListener("click", (e) => {
        e.stopPropagation();
        roomEnergyDialog(ctx, id, () => { changed = true; setTimeout(drawPower, 50); });
      });
      const off = h("button", { class: "hp-round small", "aria-label": t("remove") }, icon("mdi:close"));
      off.addEventListener("click", (e) => {
        e.stopPropagation();
        changed = true;
        setRoomPower(ctx, areaId, id, true);
        setTimeout(drawPower, 50);
      });
      // The row opens the picker (to add or swap a sensor); the cross takes this one away.
      const row = h("div", { class: "hp-qrow", role: "button", "aria-label": t("rp_power_change") }, h("span", { class: "hp-qrow-ic" }, icon("mdi:flash")),
        h("div", { class: "hp-qrow-text" }, h("b", {}, st.attributes.friendly_name || entityName(ctx.hass, id)),
          h("small", {}, [fmtState(ctx.hass, st) || st.state, eId ? entityName(ctx.hass, eId) : t("rp_energy_none")].join(" \u00b7 "))),
        kwh, off, icon("mdi:chevron-right"));
      row.addEventListener("click", pick);
      return row;
    };
    const addRow = h("div", { class: "hp-qrow", role: "button" }, h("span", { class: "hp-qrow-ic" }, icon(ids.length ? "mdi:plus" : "mdi:flash")),
      h("div", { class: "hp-qrow-text" }, h("b", {}, t(ids.length ? "rp_power_add" : "rp_power_none")), ids.length ? null : h("small", {}, t("rp_power_pick"))),
      icon("mdi:chevron-right"));
    addRow.addEventListener("click", pick);
    powerBox.replaceChildren(...ids.map(sensorRow), addRow);
  };
  drawPower();
  // Which thermostat stands in the ring (and for the room's temperature without a sensor), when there are several (#56).
  const climates = ctx.settings.arrange(C, roomItems(ctx, area), (k) => !!hass.states[k] || SPECIAL.test(k)).items.filter((k) => domainOf(k) === "climate" && hass.states[k]);
  const climBox = h("div", { class: "hp-qlist" });
  const drawClimate = () => {
    const cur = ctx.settings.s.roomClimate?.[areaId];
    const pick = climates.includes(cur) ? cur : null;
    const auto = climateTiles(ctx.hass, climates).ring;
    const row = (id) => {
      const st = id && ctx.hass.states[id];
      const r = h("div", { class: "hp-qrow", role: "button", "aria-pressed": String(pick === id) }, h("span", { class: "hp-qrow-ic" }, icon(id ? entityIcon(ctx.hass, st) : "mdi:auto-fix")),
        h("div", { class: "hp-qrow-text" }, h("b", {}, id ? entityName(ctx.hass, id, area.name) : t("automatic")),
          h("small", {}, id ? fmtState(ctx.hass, st) || st?.state || "" : entityName(ctx.hass, auto, area.name))),
        pick === id ? icon("mdi:check") : null);
      r.addEventListener("click", () => { changed = true; setRoomClimate(ctx, areaId, id); setTimeout(drawClimate, 50); });
      return r;
    };
    climBox.replaceChildren(row(null), ...climates.map(row));
  };
  if (climates.length > 1) drawClimate();
  sheet.body.append(h("p", { class: "hp-muted small" }, t("rp_customise_hint")),
    ...(cats.length ? [h("div", { class: "hp-label hp-ov-label" }, t("rp_open_default")), openBox] : []),
    h("div", { class: "hp-label hp-ov-label" }, t("rp_power")), h("p", { class: "hp-muted small" }, t("rp_power_hint")), powerBox,
    ...(climates.length > 1 ? [h("div", { class: "hp-label hp-ov-label" }, t("room_climate")), h("p", { class: "hp-muted small" }, t("room_climate_hint")), climBox] : []),
    camLabel, camHint, camBox,
    ...(presRows.length > 1 ? [h("div", { class: "hp-label hp-ov-label" }, t("rp_motion")), h("p", { class: "hp-muted small" }, t("rp_pres_hint")), presBox] : []),
    list, h("div", { class: "hp-sheet-actions hp-app-foot" }, add, done));
  draw();
  // Devices added through the add dialog show up here as soon as the settings change.
  sheet.updaters.push(() => { const sig = JSON.stringify([ctx.settings.cont(C), ctx.settings.cont(camC)]); if (sig !== sheet._sig) { sheet._sig = sig; draw(); drawCamsEdit(); } });
}

/** Add or remove any camera entity in Home Assistant to/from this room's camera strip. */
function roomCamDialog(ctx, areaId, camC, done) {
  const hass = ctx.hass;
  const area = ctx.model.areaById.get(areaId);
  const sheet = openSheet(ctx, { title: t("cameras"), subtitle: area?.name, cls: "small" });
  const search = h("input", { class: "hp-input", type: "search", placeholder: t("search") });
  const list = h("div", { class: "hp-add-list" });
  const nativeSet = new Set(area ? areaCameraIds(ctx, area) : []);
  const allCams = Object.keys(hass.states)
    .filter((id) => id.startsWith("camera."))
    .map((id) => ({ id, here: nativeSet.has(id) }))
    .sort((a, b) => (a.here === b.here ? 0 : a.here ? -1 : 1));
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const full = (id) => String(hass.states[id]?.attributes.friendly_name || entityName(hass, id));
    const curSet = new Set([
      ...(ctx.settings.cont(camC).added || []),
      ...nativeSet
    ].filter((id) => !(ctx.settings.cont(camC).hidden || []).includes(id)));
    const hits = allCams.filter((x) => !q || `${full(x.id)} ${x.id}`.toLowerCase().includes(q));
    const rows = [];
    let head = null;
    for (const x of hits) {
      const g = x.here ? area?.name || "" : t("other");
      if (g !== head) { head = g; rows.push(h("div", { class: "hp-add-group" }, g)); }
      const st = hass.states[x.id];
      const there = curSet.has(x.id);
      const row = h("button", { class: `hp-add-row ${there ? "there" : ""}` }, h("div", { class: "hp-tile-icon" }, icon("mdi:cctv")),
        h("div", { class: "hp-add-text" }, h("div", {}, full(x.id)), h("small", {}, `${x.id} · ${fmtState(hass, st) || st?.state || ""}`)),
        icon(there ? "mdi:check" : "mdi:plus"));
      row.addEventListener("click", () => {
        if (there) {
          ctx.settings.hide(camC, x.id);
        } else {
          ctx.settings.unhide(camC, x.id);
          if (!nativeSet.has(x.id)) ctx.settings.add(camC, x.id, [...nativeSet]);
        }
        sheet.close();
        done?.();
      });
      rows.push(row);
    }
    list.replaceChildren(...(rows.length ? rows : [h("div", { class: "hp-empty" }, t("nothing_found"))]));
  };
  search.addEventListener("input", render);
  render();
  sheet.body.append(search, list);
}

/** Keep (or with null drop, back to automatic) the thermostat in a room's ring in the house setting roomClimate. */
function setRoomClimate(ctx, areaId, id) {
  ctx.settings.update((x) => {
    const all = { ...(x.roomClimate || {}) };
    if (id) all[areaId] = id;
    else delete all[areaId];
    x.roomClimate = all;
  });
}

/**
 * Light group helpers added to a room by hand that the popup would otherwise leave out because their own lamps
 * are in the room too (A253, #180). Not Hue's own groups, which have their own switch (A137).
 */
export function addedLightGroups(hass, tiles, once, added) {
  const kept = new Set(once);
  return tiles.filter((id) => id.startsWith("light.") && added.has(id) && !kept.has(id) && Array.isArray(hass.states[id]?.attributes?.entity_id)
    && hass.states[id].attributes.is_hue_group !== true);
}

/** Add (or with remove take out) one of a room's power sensors in the house setting roomPower. */
function setRoomPower(ctx, areaId, id, remove = false) {
  ctx.settings.update((x) => {
    const all = { ...(x.roomPower || {}) };
    const next = roomPowerWith(all, areaId, id, remove);
    if (next) all[areaId] = next;
    else delete all[areaId];
    x.roomPower = all;
  });
}

/** Keep (or with null drop, back to automatic) the energy sensor behind one power sensor (#98). */
function setRoomEnergy(ctx, powerId, id) {
  ctx.settings.update((x) => {
    const all = { ...(x.roomPowerEnergy || {}) };
    if (id) all[powerId] = id;
    else delete all[powerId];
    x.roomPowerEnergy = all;
  });
}

/**
 * Which energy sensor gives "today" for this power sensor. Automatic pairs them by name, which a
 * meter with several channels can leave undecided -- then it is picked here (#98).
 */
function roomEnergyDialog(ctx, powerId, done) {
  const hass = ctx.hass;
  const sheet = openSheet(ctx, { title: t("rp_energy_pick"), subtitle: entityName(hass, powerId), cls: "small" });
  const { here, other } = energyCandidates(hass, powerId);
  const chosen = ctx.settings.s.roomPowerEnergy?.[powerId] || null;
  const auto = meterSensors(hass, powerId).energy;
  const row = (id) => {
    const st = id && hass.states[id];
    const r = h("div", { class: "hp-qrow", role: "button", "aria-pressed": String(chosen === id) },
      h("span", { class: "hp-qrow-ic" }, icon(id ? "mdi:counter" : "mdi:auto-fix")),
      h("div", { class: "hp-qrow-text" }, h("b", {}, id ? entityName(hass, id) : t("automatic")),
        h("small", {}, id ? fmtState(hass, st) || st?.state || id : auto ? entityName(hass, auto) : t("rp_energy_none"))),
      chosen === id ? icon("mdi:check") : null);
    r.addEventListener("click", () => { setRoomEnergy(ctx, powerId, id); sheet.close(); done?.(); });
    return r;
  };
  const rows = [row(null)];
  for (const id of here) rows.push(row(id));
  if (other.length) {
    rows.push(h("div", { class: "hp-add-group" }, t("other")));
    for (const id of other) rows.push(row(id));
  }
  sheet.body.append(h("p", { class: "hp-muted small" }, t("rp_energy_hint")), h("div", { class: "hp-qlist" }, ...rows));
}

/** Add a power sensor to the room (a tap on one already there takes it out): the room's own first, then every other one, with a search. */
function roomPowerDialog(ctx, areaId, done) {
  const hass = ctx.hass;
  const area = ctx.model.areaById.get(areaId);
  const sheet = openSheet(ctx, { title: t("rp_power_pick"), subtitle: area?.name, cls: "small" });
  const search = h("input", { class: "hp-input", type: "search", placeholder: t("search") });
  const list = h("div", { class: "hp-add-list" });
  const all = roomPowerCandidates(hass, areaId);
  const cur = roomPowerIds(hass, ctx.settings.s.roomPower, areaId);
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const full = (id) => String(hass.states[id]?.attributes.friendly_name || entityName(hass, id));
    const hits = all.filter((x) => !q || `${full(x.id)} ${x.id}`.toLowerCase().includes(q));
    const rows = [];
    let head = null;
    for (const x of hits) {
      const g = x.here ? area?.name || "" : t("other");
      if (g !== head) { head = g; rows.push(h("div", { class: "hp-add-group" }, g)); }
      const st = hass.states[x.id];
      const there = cur.includes(x.id);
      const row = h("button", { class: `hp-add-row ${there ? "there" : ""}` }, h("div", { class: "hp-tile-icon" }, icon("mdi:flash")),
        h("div", { class: "hp-add-text" }, h("div", {}, full(x.id)), h("small", {}, fmtState(hass, st) || st?.state || x.id)),
        icon(there ? "mdi:check" : "mdi:plus"));
      row.addEventListener("click", () => {
        setRoomPower(ctx, areaId, x.id, there);
        sheet.close();
        done?.();
      });
      rows.push(row);
    }
    list.replaceChildren(...(rows.length ? rows : [h("div", { class: "hp-empty" }, t("nothing_found"))]));
  };
  search.addEventListener("input", render);
  render();
  sheet.body.append(search, list);
}
