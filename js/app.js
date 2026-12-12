"use strict";
/* 海湖國小教室資訊設備盤點（多人共用版）
   參考阿凱老師開源專案 cagoooo/smes-inventory（MIT）流程改作。
   資料與照片存 Supabase，登入限學校網域 + allowed_users 允許名單。 */

const cfg = window.APP_CONFIG || {};
const SCHOOL_DOMAIN = cfg.SCHOOL_DOMAIN || "mail.hwes.tyc.edu.tw";
const STATUS_LABEL = {
  normal: "正常", faulty: "故障", repair: "待修", retired: "待報廢", unknown: "待確認",
};
const ROLE_LABEL = { admin: "管理員", inventory: "盤點人員", viewer: "唯讀" };

let sb = null;
let currentUser = null;
let currentRole = null;
let rooms = [];
let devices = [];
let records = [];
let currentRoomId = null;
let pendingPhoto = null; // { blob, dataUrl }

const $ = (id) => document.getElementById(id);
const canWrite = () => currentRole === "admin" || currentRole === "inventory";
const roomName = (id) => (rooms.find((r) => r.id === id) || {}).name || "（未指定教室）";

function show(id) {
  ["view-setup", "view-login", "view-denied", "view-app"].forEach((v) =>
    $(v).classList.toggle("hidden", v !== id));
  $("bottom-nav").classList.toggle("hidden", id !== "view-app");
  $("user-box").classList.toggle("hidden", !currentUser);
}

function setMsg(id, text, kind) {
  const el = $(id);
  el.textContent = text || "";
  el.className = "msg" + (kind ? " " + kind : "");
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* 取得年份可能是民國年（110）或西元年（2021），統一換算機齡 */
function deviceAge(year) {
  const y = Number(year);
  if (!y) return null;
  const adYear = y < 1911 ? y + 1911 : y;
  const age = new Date().getFullYear() - adYear;
  return age >= 0 && age < 60 ? age : null;
}
function ageBadge(year) {
  const age = deviceAge(year);
  if (age === null) return "";
  if (age >= 8) return `<span class="badge badge-red">${age} 年・優先汰換</span>`;
  if (age >= 5) return `<span class="badge badge-orange">${age} 年・老舊</span>`;
  return `<span class="badge badge-green">${age} 年</span>`;
}
function ageClass(year) {
  const age = deviceAge(year);
  if (age === null) return "";
  if (age >= 8) return "age-red";
  if (age >= 5) return "age-orange";
  return "";
}
function statusBadge(status) {
  const cls = status === "normal" ? "badge-green"
    : status === "faulty" || status === "retired" ? "badge-red"
    : status === "repair" ? "badge-orange" : "badge-gray";
  return `<span class="badge ${cls}">${STATUS_LABEL[status] || status}</span>`;
}
function fmtTime(iso) {
  if (!iso) return "尚未盤點";
  const d = new Date(iso);
  return d.toLocaleString("zh-TW", { hour12: false });
}

/* ---------------- 登入 ---------------- */

async function init() {
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
    show("view-setup");
    return;
  }
  sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  $("btn-login").addEventListener("click", login);
  $("btn-logout").addEventListener("click", logout);
  $("btn-denied-logout").addEventListener("click", logout);
  bindAppEvents();

  sb.auth.onAuthStateChange((_event, session) => {
    handleSession(session);
  });
  const { data } = await sb.auth.getSession();
  handleSession(data.session);
}

async function login() {
  setMsg("login-msg", "前往 Google 登入…");
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.href.split("#")[0],
      queryParams: { hd: SCHOOL_DOMAIN, prompt: "select_account" },
    },
  });
  if (error) setMsg("login-msg", "登入失敗：" + error.message, "error");
}

async function logout() {
  await sb.auth.signOut();
  currentUser = null;
  currentRole = null;
  show("view-login");
}

let handlingSession = false;
async function handleSession(session) {
  if (handlingSession) return;
  if (!session || !session.user) {
    currentUser = null;
    currentRole = null;
    show("view-login");
    return;
  }
  handlingSession = true;
  try {
    currentUser = session.user;
    const email = (currentUser.email || "").toLowerCase();
    $("user-email").textContent = email;

    if (!email.endsWith("@" + SCHOOL_DOMAIN)) {
      $("denied-msg").textContent =
        `這個帳號（${email}）不是 @${SCHOOL_DOMAIN} 學校帳號，請換學校帳號登入。`;
      show("view-denied");
      return;
    }
    const { data: row, error } = await sb
      .from("allowed_users")
      .select("email, role")
      .eq("email", email)
      .maybeSingle();
    if (error || !row) {
      $("denied-msg").textContent =
        `你的學校帳號（${email}）尚未開通，請聯絡資訊組長加入允許名單。`;
      show("view-denied");
      return;
    }
    currentRole = row.role;
    $("user-role").textContent = ROLE_LABEL[currentRole] || currentRole;
    show("view-app");
    applyRoleUi();
    await loadAll();
  } finally {
    handlingSession = false;
  }
}

function applyRoleUi() {
  const writable = canWrite();
  ["btn-add-room", "btn-save-device", "btn-recognize"].forEach((id) => {
    $(id).disabled = !writable;
  });
  if (!writable) {
    setMsg("form-msg", "你是唯讀帳號，可以查看資料，不能新增或修改。");
  }
}

/* ---------------- 資料載入 ---------------- */

async function loadAll() {
  const [roomsRes, devicesRes, recordsRes] = await Promise.all([
    sb.from("rooms").select("*").eq("is_active", true)
      .order("sort_order").order("name"),
    sb.from("devices").select("*").order("property_no"),
    sb.from("inventory_records").select("*")
      .order("recorded_at", { ascending: false }).limit(50),
  ]);
  if (roomsRes.error || devicesRes.error) {
    setMsg("form-msg", "載入資料失敗，請重新整理再試。", "error");
    return;
  }
  rooms = roomsRes.data || [];
  devices = devicesRes.data || [];
  records = recordsRes.data || [];
  renderAll();
}

function renderAll() {
  // 已用過的自訂設備類型自動加入建議清單，下次直接選
  const list = $("device-type-list");
  if (list) {
    const known = new Set([...list.options].map((o) => o.value));
    for (const d of devices) {
      if (d.device_type && !known.has(d.device_type)) {
        const opt = document.createElement("option");
        opt.value = d.device_type;
        list.appendChild(opt);
        known.add(d.device_type);
      }
    }
  }
  renderStats();
  renderRooms();
  renderRoomPanel();
  renderManage();
  renderLineText();
}

function roomDevices(roomId) {
  return devices.filter((d) => d.room_id === roomId);
}
function inventoriedCount(list) {
  return list.filter((d) => d.last_inventoried_at).length;
}

function renderStats() {
  const total = devices.length;
  const done = inventoriedCount(devices);
  const faulty = devices.filter((d) => d.status === "faulty" || d.status === "repair").length;
  const old = devices.filter((d) => (deviceAge(d.acquired_year) ?? 0) >= 8).length;
  const html = `
    <div class="stat"><div class="num">${rooms.length}</div><div class="label">教室</div></div>
    <div class="stat"><div class="num">${total}</div><div class="label">設備總數</div></div>
    <div class="stat"><div class="num">${done}</div><div class="label">已盤點</div></div>
    <div class="stat warn"><div class="num">${total - done}</div><div class="label">未盤點</div></div>
    <div class="stat bad"><div class="num">${faulty}</div><div class="label">故障／待修</div></div>
    <div class="stat warn"><div class="num">${old}</div><div class="label">8 年以上</div></div>`;
  $("overview-stats").innerHTML = html;
  $("manage-stats").innerHTML = html;
}

/* ---------------- 教室 ---------------- */

function renderRooms() {
  const keyword = $("room-search").value.trim();
  const list = rooms.filter((r) => !keyword || r.name.includes(keyword));
  $("rooms-empty").classList.toggle("hidden", rooms.length > 0);
  $("room-list").innerHTML = list.map((room) => {
    const devs = roomDevices(room.id);
    const done = inventoriedCount(devs);
    const pct = devs.length ? Math.round((done / devs.length) * 100) : 0;
    return `
      <button type="button" class="room-card ${room.id === currentRoomId ? "selected" : ""}"
              data-room-id="${room.id}">
        <div class="name">${escapeHtml(room.name)}</div>
        <div class="meta">${devs.length} 台設備・已盤 ${done} 台（${pct}%）</div>
        <div class="progress-bar"><div style="width:${pct}%"></div></div>
      </button>`;
  }).join("");
  document.querySelectorAll("[data-room-id]").forEach((el) => {
    el.addEventListener("click", () => openRoom(el.dataset.roomId));
  });
}

async function addRoom() {
  const name = $("new-room-name").value.trim();
  if (!name) { alert("請先打教室名稱"); return; }
  const existing = rooms.find((r) => r.name === name);
  if (existing) {
    openRoom(existing.id);
    $("new-room-name").value = "";
    return;
  }
  const { data, error } = await sb.from("rooms")
    .insert({ name, created_by: currentUser.email })
    .select().single();
  if (error) {
    // 兩人同時新增同一間時，名稱唯一會擋下重複，重新載入即可
    await loadAll();
    const again = rooms.find((r) => r.name === name);
    if (again) { openRoom(again.id); $("new-room-name").value = ""; return; }
    alert("新增教室失敗：" + error.message);
    return;
  }
  await audit("create", "rooms", data.id, { name });
  $("new-room-name").value = "";
  await loadAll();
  openRoom(data.id);
}

function openRoom(roomId) {
  currentRoomId = roomId;
  renderRooms();
  renderRoomPanel();
  $("room-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderRoomPanel() {
  const panel = $("room-panel");
  if (!currentRoomId) { panel.classList.add("hidden"); return; }
  panel.classList.remove("hidden");
  $("current-room-title").textContent = "🏫 " + roomName(currentRoomId);
  const devs = roomDevices(currentRoomId);
  const done = inventoriedCount(devs);
  $("room-progress").textContent =
    `本教室 ${devs.length} 台設備，已盤點 ${done} 台，未盤點 ${devs.length - done} 台。` +
    (canWrite() ? "拍財產標籤或手動新增都可以。" : "（唯讀帳號）");

  $("room-devices").innerHTML = devs.length ? devs.map((d) => `
    <div class="device-item ${ageClass(d.acquired_year)}">
      <div class="title">${escapeHtml(d.device_type || "設備")}・${escapeHtml(d.property_no)}
        ${statusBadge(d.status)}${ageBadge(d.acquired_year)}</div>
      <div class="meta">
        ${escapeHtml([d.brand, d.model].filter(Boolean).join(" ") || "廠牌型號未填")}
        ${d.acquired_year ? `・取得年份 ${d.acquired_year}` : ""}
        ${d.custodian ? `・保管單位/人 ${escapeHtml(d.custodian)}` : ""}${d.useful_life_years ? `・使用年限 ${d.useful_life_years} 年` : ""}${d.storage_location ? `・存放地點 ${escapeHtml(d.storage_location)}` : ""}<br>
        最後盤點：${fmtTime(d.last_inventoried_at)}
        ${d.last_inventoried_by ? `（${escapeHtml(d.last_inventoried_by)}）` : ""}
        ${d.note ? `<br>備註：${escapeHtml(d.note)}` : ""}
      </div>
      ${canWrite() ? `<div class="row gap">
        <button type="button" class="btn btn-small" data-check="${d.id}">✔ 盤點確認</button>
        <button type="button" class="btn btn-small" data-edit="${d.id}">✏️ 編輯</button>
      </div>` : ""}
    </div>`).join("")
    : `<p class="muted">這間教室還沒有設備紀錄，拍第一台的財產標籤開始建檔。</p>`;

  document.querySelectorAll("[data-check]").forEach((el) =>
    el.addEventListener("click", () => checkDevice(el.dataset.check)));
  document.querySelectorAll("[data-edit]").forEach((el) =>
    el.addEventListener("click", () => editDevice(el.dataset.edit)));
}

/* ---------------- 拍照與 AI 辨識 ---------------- */

function handlePhotoFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      // 縮圖到最長邊 1600px、轉 JPEG，省上傳流量與辨識額度
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        pendingPhoto = { blob, dataUrl: canvas.toDataURL("image/jpeg", 0.85) };
        $("photo-preview").src = pendingPhoto.dataUrl;
        $("photo-preview-box").classList.remove("hidden");
        setMsg("form-msg", "照片好了，按「AI 辨識」自動填，或直接手動填寫後儲存。");
      }, "image/jpeg", 0.85);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function clearPhoto() {
  pendingPhoto = null;
  $("photo-preview-box").classList.add("hidden");
  $("photo-camera").value = "";
  $("photo-album").value = "";
}

function markAiFilled(id, value) {
  if (value === null || value === undefined || value === "") return;
  const el = $(id);
  el.value = value;
  el.classList.add("ai-filled");
}

async function recognizePhoto() {
  if (!pendingPhoto) { alert("請先拍照或選照片"); return; }
  const btn = $("btn-recognize");
  btn.disabled = true;
  btn.textContent = "🤖 辨識中…";
  try {
    const base64 = pendingPhoto.dataUrl.split(",")[1];
    const { data, error } = await sb.functions.invoke("recognize-label", {
      body: { imageBase64: base64, mimeType: "image/jpeg" },
    });
    if (error || !data || data.error) {
      const detail = (data && data.error) || "辨識服務尚未啟用";
      setMsg("form-msg", `AI 辨識未成功（${detail}），請手動填寫後儲存。`, "error");
      return;
    }
    markAiFilled("f-property-no", data.propertyNo);
    markAiFilled("f-brand", data.brand);
    markAiFilled("f-model", data.model);
    markAiFilled("f-serial-no", data.serialNo);
    markAiFilled("f-acquired-year", data.acquiredYear);
    if (data.deviceType) markAiFilled("f-device-type", data.deviceType);
    markAiFilled("f-custodian", data.custodian);
    markAiFilled("f-useful-life", data.usefulLifeYears);
    markAiFilled("f-storage-location", data.storageLocation);
    setMsg("form-msg", "AI 辨識完成，綠色欄位請檢查修正後再儲存。", "ok");
  } catch (e) {
    setMsg("form-msg", "AI 辨識連線失敗，請手動填寫後儲存。", "error");
  } finally {
    btn.disabled = !canWrite();
    btn.textContent = "🤖 AI 辨識";
  }
}

/* ---------------- 設備儲存 ---------------- */

function readForm() {
  const year = parseInt($("f-acquired-year").value, 10);
  const life = parseInt($("f-useful-life").value, 10);
  return {
    property_no: $("f-property-no").value.trim(),
    device_type: normalizeDeviceType($("f-device-type").value),
    brand: $("f-brand").value.trim() || null,
    model: $("f-model").value.trim() || null,
    serial_no: $("f-serial-no").value.trim() || null,
    acquired_year: Number.isFinite(year) ? year : null,
    custodian: $("f-custodian").value.trim() || null,
    useful_life_years: Number.isFinite(life) && life > 0 ? life : null,
    storage_location: $("f-storage-location").value.trim() || null,
    status: $("f-status").value,
    note: $("f-note").value.trim() || null,
  };
}

function resetForm() {
  $("device-form").reset();
  $("f-device-id").value = "";
  document.querySelectorAll(".ai-filled").forEach((el) => el.classList.remove("ai-filled"));
  clearPhoto();
  setMsg("form-msg", "");
}

function editDevice(deviceId) {
  const d = devices.find((x) => x.id === deviceId);
  if (!d) return;
  $("f-device-id").value = d.id;
  $("f-property-no").value = d.property_no || "";
  $("f-device-type").value = d.device_type || "";
  $("f-brand").value = d.brand || "";
  $("f-model").value = d.model || "";
  $("f-serial-no").value = d.serial_no || "";
  $("f-acquired-year").value = d.acquired_year || "";
  $("f-custodian").value = d.custodian || "";
  $("f-useful-life").value = d.useful_life_years || "";
  $("f-storage-location").value = d.storage_location || "";
  $("f-status").value = d.status || "normal";
  $("f-note").value = d.note || "";
  setMsg("form-msg", `正在編輯 ${d.property_no}，儲存後會更新同一筆並記錄盤點。`);
  $("device-form").scrollIntoView({ behavior: "smooth" });
}

async function uploadPhoto(propertyNo) {
  if (!pendingPhoto) return null;
  const safe = propertyNo.replace(/[^A-Za-z0-9_-]/g, "_");
  const path = `${new Date().getFullYear()}/${safe}-${Date.now()}.jpg`;
  const { error } = await sb.storage.from("inventory-photos")
    .upload(path, pendingPhoto.blob, { contentType: "image/jpeg" });
  if (error) throw new Error("照片上傳失敗：" + error.message);
  return path;
}

async function audit(action, entity, entityId, detail) {
  await sb.from("audit_log").insert({
    action, entity, entity_id: entityId ? String(entityId) : null,
    detail: detail || null, actor: currentUser.email,
  });
}

async function recordInventory(deviceId, roomId, result, note) {
  await sb.from("inventory_records").insert({
    device_id: deviceId, room_id: roomId, result,
    note: note || null, recorded_by: currentUser.email,
  });
}

async function saveDevice(event) {
  event.preventDefault();
  if (!canWrite()) return;
  if (!currentRoomId) { alert("請先選擇教室"); return; }
  const form = readForm();
  if (!form.property_no) { alert("財產編號必填"); return; }

  const editingId = $("f-device-id").value || null;
  const btn = $("btn-save-device");
  btn.disabled = true;
  try {
    // 財產編號重複檢查：同一台被兩個人盤到時更新同一筆，不重複建檔
    const { data: existing } = await sb.from("devices")
      .select("*").eq("property_no", form.property_no).maybeSingle();

    let moved = false;
    if (existing && existing.id !== editingId) {
      if (existing.room_id && existing.room_id !== currentRoomId) {
        const ok = confirm(
          `財產編號 ${form.property_no} 原本在「${roomName(existing.room_id)}」，` +
          `現在出現在「${roomName(currentRoomId)}」。\n要更新為搬到這間教室嗎？`);
        if (!ok) { setMsg("form-msg", "已取消儲存，請確認財產編號是否打錯。", "error"); return; }
        moved = true;
      } else {
        const ok = confirm(
          `財產編號 ${form.property_no} 已有紀錄，要更新這一筆並記錄本次盤點嗎？`);
        if (!ok) return;
      }
    }

    const photoPath = await uploadPhoto(form.property_no);
    const nowIso = new Date().toISOString();
    // 拍照盤點找到既有紀錄時，表單空白欄位不覆蓋清冊已有的資料
    // （明確按「編輯」進來時 editingId 有值，仍可清空欄位）
    const mergedForm = { ...form };
    if (existing && !editingId) {
      for (const key of ["device_type", "brand", "model", "serial_no",
        "acquired_year", "custodian", "useful_life_years", "storage_location", "note"]) {
        if (mergedForm[key] === null || mergedForm[key] === "") {
          mergedForm[key] = existing[key] ?? null;
        }
      }
    }
    const payload = {
      ...mergedForm,
      room_id: currentRoomId,
      last_inventoried_at: nowIso,
      last_inventoried_by: currentUser.email,
    };
    if (photoPath) payload.photo_path = photoPath;

    let saved;
    const targetId = editingId || (existing && existing.id);
    if (targetId) {
      const { data, error } = await sb.from("devices")
        .update(payload).eq("id", targetId).select().single();
      if (error) throw new Error(error.message);
      saved = data;
    } else {
      const { data, error } = await sb.from("devices")
        .insert({ ...payload, created_by: currentUser.email })
        .select().single();
      if (error) throw new Error(error.message);
      saved = data;
    }

    await recordInventory(saved.id, currentRoomId,
      moved ? "moved" : form.status === "faulty" ? "faulty" : "found",
      moved ? `由 ${roomName(existing.room_id)} 搬入` : form.note);
    await audit(targetId ? "update" : "create", "devices", saved.id,
      { property_no: form.property_no, room: roomName(currentRoomId), moved });

    setMsg("form-msg",
      `✅ ${form.property_no} 已儲存${moved ? "（已更新搬教室）" : ""}，可以拍下一台。`, "ok");
    resetForm();
    setMsg("form-msg", `✅ ${form.property_no} 已儲存，可以拍下一台。`, "ok");
    await loadAll();
  } catch (e) {
    setMsg("form-msg", "儲存失敗：" + e.message, "error");
  } finally {
    btn.disabled = !canWrite();
  }
}

async function checkDevice(deviceId) {
  if (!canWrite()) return;
  const d = devices.find((x) => x.id === deviceId);
  if (!d) return;
  const nowIso = new Date().toISOString();
  const { error } = await sb.from("devices").update({
    last_inventoried_at: nowIso, last_inventoried_by: currentUser.email,
  }).eq("id", deviceId);
  if (error) { alert("盤點確認失敗：" + error.message); return; }
  await recordInventory(deviceId, d.room_id, "found", null);
  await loadAll();
}

/* ---------------- 管理後台 ---------------- */

function renderManage() {
  // 教室狀態
  $("room-status-table").innerHTML = `
    <tr><th>教室</th><th>設備數</th><th>已盤點</th><th>未盤點</th><th>故障／待修</th><th>完成率</th></tr>
    ${rooms.map((room) => {
      const devs = roomDevices(room.id);
      const done = inventoriedCount(devs);
      const faulty = devs.filter((d) => d.status === "faulty" || d.status === "repair").length;
      const pct = devs.length ? Math.round((done / devs.length) * 100) + "%" : "—";
      return `<tr><td>${escapeHtml(room.name)}</td><td>${devs.length}</td>
        <td>${done}</td><td>${devs.length - done}</td><td>${faulty}</td><td>${pct}</td></tr>`;
    }).join("") || '<tr><td colspan="6">尚無教室</td></tr>'}`;

  renderDeviceTable();

  $("records-list").innerHTML = records.length ? records.map((r) => {
    const d = devices.find((x) => x.id === r.device_id);
    return `<div class="record-item">
      ${fmtTime(r.recorded_at)}・${escapeHtml(roomName(r.room_id))}・
      ${escapeHtml(d ? d.property_no : "（設備已刪除）")}・
      ${escapeHtml({ found: "盤到", moved: "搬教室", missing: "找不到", faulty: "故障" }[r.result] || r.result)}
      <span class="muted">（${escapeHtml(r.recorded_by)}）</span>
      ${r.note ? `<br><span class="muted">${escapeHtml(r.note)}</span>` : ""}
    </div>`;
  }).join("") : '<p class="muted">尚無盤點紀錄。</p>';
}

function renderDeviceTable() {
  const keyword = ($("device-search").value || "").trim().toLowerCase();
  const list = devices.filter((d) => !keyword ||
    [d.property_no, d.brand, d.model, d.device_type, d.custodian, d.storage_location, roomName(d.room_id)]
      .join(" ").toLowerCase().includes(keyword));
  $("device-table").innerHTML = `
    <tr><th>教室</th><th>財產編號</th><th>類型</th><th>廠牌型號</th>
        <th>取得年份</th><th>機齡</th><th>使用年限</th><th>保管單位/人</th><th>存放地點</th><th>狀態</th><th>最後盤點</th></tr>
    ${list.map((d) => `<tr>
      <td>${escapeHtml(roomName(d.room_id))}</td>
      <td>${escapeHtml(d.property_no)}</td>
      <td>${escapeHtml(d.device_type || "")}</td>
      <td>${escapeHtml([d.brand, d.model].filter(Boolean).join(" "))}</td>
      <td>${d.acquired_year ?? ""}</td>
      <td>${deviceAge(d.acquired_year) ?? ""}${ageBadge(d.acquired_year)}</td>
      <td>${d.useful_life_years ? d.useful_life_years + " 年" : ""}</td>
      <td>${escapeHtml(d.custodian || "")}</td>
      <td>${escapeHtml(d.storage_location || "")}</td>
      <td>${statusBadge(d.status)}</td>
      <td>${fmtTime(d.last_inventoried_at)}</td>
    </tr>`).join("") || '<tr><td colspan="11">尚無設備紀錄</td></tr>'}`;
}

/* ---------------- Excel 匯出 / 匯入 ---------------- */

function deviceRow(d) {
  return {
    "教室": roomName(d.room_id),
    "財產編號": d.property_no,
    "設備類型": d.device_type || "",
    "廠牌": d.brand || "",
    "型號": d.model || "",
    "序號": d.serial_no || "",
    "取得年份": d.acquired_year ?? "",
    "機齡": deviceAge(d.acquired_year) ?? "",
    "使用年限": d.useful_life_years ?? "",
    "保管單位/人": d.custodian || "",
    "存放地點": d.storage_location || "",
    "狀態": STATUS_LABEL[d.status] || d.status,
    "最後盤點時間": d.last_inventoried_at ? fmtTime(d.last_inventoried_at) : "",
    "最後盤點者": d.last_inventoried_by || "",
    "備註": d.note || "",
  };
}

async function exportExcel() {
  if (!window.XLSX) { alert("Excel 元件載入失敗，請檢查網路後重新整理"); return; }
  const wb = window.XLSX.utils.book_new();

  const all = devices.map(deviceRow);
  window.XLSX.utils.book_append_sheet(wb,
    window.XLSX.utils.json_to_sheet(all.length ? all : [{ "教室": "", "財產編號": "" }]),
    "設備清單");

  const summary = rooms.map((room) => {
    const devs = roomDevices(room.id);
    const done = inventoriedCount(devs);
    return {
      "教室": room.name, "設備數": devs.length, "已盤點": done,
      "未盤點": devs.length - done,
      "故障待修": devs.filter((d) => d.status === "faulty" || d.status === "repair").length,
      "完成率": devs.length ? Math.round((done / devs.length) * 100) + "%" : "",
    };
  });
  window.XLSX.utils.book_append_sheet(wb,
    window.XLSX.utils.json_to_sheet(summary.length ? summary : [{ "教室": "" }]),
    "各教室彙總");

  const faulty = devices
    .filter((d) => d.status === "faulty" || d.status === "repair")
    .map(deviceRow);
  window.XLSX.utils.book_append_sheet(wb,
    window.XLSX.utils.json_to_sheet(faulty.length ? faulty : [{ "教室": "", "財產編號": "" }]),
    "故障待修");

  const pending = devices.filter((d) => !d.last_inventoried_at).map(deviceRow);
  window.XLSX.utils.book_append_sheet(wb,
    window.XLSX.utils.json_to_sheet(pending.length ? pending : [{ "教室": "", "財產編號": "" }]),
    "未盤點");

  const today = new Date().toISOString().slice(0, 10);
  window.XLSX.writeFile(wb, `海湖教室資訊設備盤點-${today}.xlsx`);
  await audit("export", "devices", null, { count: devices.length });
  setMsg("manage-msg", `✅ Excel 已產出（設備 ${devices.length} 台、四張工作表）。`, "ok");
}

function downloadTemplate() {
  if (!window.XLSX) { alert("Excel 元件載入失敗，請檢查網路後重新整理"); return; }
  const wb = window.XLSX.utils.book_new();
  window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet([{
    "教室": "範例教室（請刪除）", "財產編號": "範例-001", "設備類型": "電腦",
    "廠牌": "", "型號": "", "序號": "", "取得年份": 110, "使用年限": 5,
    "保管單位/人": "", "存放地點": "",
    "狀態": "正常", "備註": "範例列，匯入前請刪除",
  }]), "設備清單");
  window.XLSX.writeFile(wb, "海湖盤點匯入範本.xlsx");
}

const STATUS_FROM_LABEL = {
  "正常": "normal", "故障": "faulty", "損壞": "faulty",
  "待修": "repair", "維修中": "repair", "送修": "repair",
  "待報廢": "retired", "報廢": "retired", "待確認": "unknown",
  normal: "normal", faulty: "faulty", repair: "repair",
  retired: "retired", unknown: "unknown",
};

/* 設備類型統一名稱：標籤/清冊寫「行動電話機」一律存「手機」 */
function normalizeDeviceType(value) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  return v === "行動電話機" ? "手機" : v;
}

/* 取得年份欄可能是民國年、民國日期字串、西元日期或 Excel 日期 */
function parseAcquiredYear(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.getFullYear();
  }
  const y = parseInt(String(value ?? "").trim(), 10);
  return Number.isFinite(y) && y > 0 && y < 3000 ? y : null;
}

function firstText(row, keys) {
  for (const key of keys) {
    const v = String(row[key] ?? "").trim();
    if (v) return v;
  }
  return "";
}

/*
 * 清冊匯入合併：清冊有填的欄位才更新，空白不覆蓋既有紀錄；
 * 沒有「狀態」欄時不把已盤到的故障/待修重置成正常；
 * 沒有「教室」欄時不清空已盤點的教室。
 */
function mergeImportPayload(existing, fields) {
  const pick = (key) => {
    const v = fields[key];
    if (v !== null && v !== undefined && v !== "") return v;
    return existing ? (existing[key] ?? null) : null;
  };
  return {
    property_no: fields.property_no,
    room_id: fields.room_id || (existing ? existing.room_id ?? null : null),
    device_type: pick("device_type"),
    brand: pick("brand"),
    model: pick("model"),
    serial_no: pick("serial_no"),
    acquired_year: pick("acquired_year"),
    custodian: pick("custodian"),
    useful_life_years: pick("useful_life_years"),
    storage_location: pick("storage_location"),
    status: fields.status || (existing ? existing.status : "normal"),
    note: pick("note"),
  };
}

async function importExcel(file) {
  if (!file || !canWrite()) return;
  if (!window.XLSX) { alert("Excel 元件載入失敗，請檢查網路後重新整理"); return; }
  setMsg("manage-msg", "匯入中…");
  try {
    const buf = await file.arrayBuffer();
    const wb = window.XLSX.read(buf, { cellDates: true });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = window.XLSX.utils.sheet_to_json(sheet);
    let ok = 0, skipped = 0;
    const seen = new Set();

    for (const row of rows) {
      const propertyNo = String(row["財產編號"] ?? row.property_no ?? "").trim();
      const roomLabel = String(row["教室"] ?? row.room ?? "").trim();
      if (!propertyNo || propertyNo.startsWith("範例")) { skipped++; continue; }
      // 同一份清冊裡財產編號重複時只匯入第一筆，避免後列默默蓋掉前列
      if (seen.has(propertyNo)) { skipped++; continue; }
      seen.add(propertyNo);

      let roomId = null;
      if (roomLabel) {
        let room = rooms.find((r) => r.name === roomLabel);
        if (!room) {
          const { data, error } = await sb.from("rooms")
            .insert({ name: roomLabel, created_by: currentUser.email })
            .select().single();
          if (error) { skipped++; continue; }
          room = data;
          rooms.push(room);
        }
        roomId = room.id;
      }
      const life = parseInt(row["使用年限"] ?? row.useful_life_years, 10);
      const statusText = String(row["狀態"] ?? "").trim();
      const existing = devices.find((d) => d.property_no === propertyNo) || null;
      const payload = mergeImportPayload(existing, {
        property_no: propertyNo,
        room_id: roomId,
        // 學校清冊欄名可能跟標籤一樣叫「財產名稱」「取得日期」，一併認
        device_type: normalizeDeviceType(firstText(row, ["設備類型", "財產名稱"])),
        brand: firstText(row, ["廠牌", "品牌"]) || null,
        model: firstText(row, ["型號"]) || null,
        serial_no: firstText(row, ["序號"]) || null,
        acquired_year: parseAcquiredYear(row["取得年份"] ?? row["取得日期"] ?? row.acquired_year),
        custodian: firstText(row, ["保管單位/人", "保管人", "保管單位"]) || null,
        useful_life_years: Number.isFinite(life) && life > 0 ? life : null,
        storage_location: firstText(row, ["存放地點", "存放位置"]) || null,
        status: statusText ? (STATUS_FROM_LABEL[statusText] || null) : null,
        note: firstText(row, ["備註"]) || null,
      });
      const { error } = await sb.from("devices")
        .upsert(payload, { onConflict: "property_no" });
      if (error) skipped++; else ok++;
    }
    await audit("import", "devices", null, { ok, skipped });
    await loadAll();
    setMsg("manage-msg", `✅ 匯入完成：成功 ${ok} 台，略過 ${skipped} 列（無財產編號、範例列或財產編號重複）。`, "ok");
  } catch (e) {
    setMsg("manage-msg", "匯入失敗：" + e.message, "error");
  } finally {
    $("excel-import").value = "";
  }
}

/* ---------------- LINE 文案 ---------------- */

function renderLineText() {
  const faulty = devices.filter((d) => d.status === "faulty" || d.status === "repair");
  const pendingRooms = rooms
    .map((room) => ({ room, left: roomDevices(room.id).filter((d) => !d.last_inventoried_at).length }))
    .filter((x) => x.left > 0);
  const lines = [
    "各位老師好，教室資訊設備盤點進度提醒：",
    `目前共 ${rooms.length} 間教室、${devices.length} 台設備，已盤點 ${inventoriedCount(devices)} 台。`,
  ];
  if (pendingRooms.length) {
    lines.push("", "尚未盤完的教室：");
    pendingRooms.forEach((x) => lines.push(`・${x.room.name}：還有 ${x.left} 台未盤點`));
  } else if (devices.length) {
    lines.push("", "所有已建檔設備都盤點完成了，謝謝各位老師協助。");
  }
  if (faulty.length) {
    lines.push("", "故障／待修設備，麻煩老師協助確認：");
    faulty.forEach((d) => lines.push(
      `・${roomName(d.room_id)} ${d.device_type || "設備"}（${d.property_no}）${STATUS_LABEL[d.status]}`));
  }
  lines.push("", "盤點時請協助確認設備在教室內、財產標籤清楚，謝謝大家。");
  $("line-text").value = lines.join("\n");
}

async function copyLineText() {
  try {
    await navigator.clipboard.writeText($("line-text").value);
    setMsg("line-msg", "✅ 已複製，貼到 LINE 就可以送出。", "ok");
  } catch {
    $("line-text").select();
    document.execCommand("copy");
    setMsg("line-msg", "✅ 已複製，貼到 LINE 就可以送出。", "ok");
  }
}

/* ---------------- 事件綁定 ---------------- */

function bindAppEvents() {
  document.querySelectorAll("#bottom-nav button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#bottom-nav button")
        .forEach((b) => b.classList.toggle("active", b === btn));
      ["inventory", "manage", "line"].forEach((tab) =>
        $("tab-" + tab).classList.toggle("hidden", tab !== btn.dataset.tab));
      if (btn.dataset.tab === "line") renderLineText();
    });
  });

  $("btn-refresh").addEventListener("click", loadAll);
  $("room-search").addEventListener("input", renderRooms);
  $("btn-add-room").addEventListener("click", addRoom);
  $("new-room-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); addRoom(); }
  });
  $("btn-close-room").addEventListener("click", () => {
    currentRoomId = null;
    renderRooms();
    renderRoomPanel();
  });

  $("photo-camera").addEventListener("change", (e) => handlePhotoFile(e.target.files[0]));
  $("photo-album").addEventListener("change", (e) => handlePhotoFile(e.target.files[0]));
  $("btn-clear-photo").addEventListener("click", clearPhoto);
  $("btn-recognize").addEventListener("click", recognizePhoto);
  $("btn-manual").addEventListener("click", () => {
    resetForm();
    $("f-property-no").focus();
  });
  $("device-form").addEventListener("submit", saveDevice);
  $("btn-reset-form").addEventListener("click", resetForm);
  document.querySelectorAll("#device-form .input").forEach((el) =>
    el.addEventListener("input", () => el.classList.remove("ai-filled")));

  $("btn-export-excel").addEventListener("click", exportExcel);
  $("btn-template").addEventListener("click", downloadTemplate);
  $("excel-import").addEventListener("change", (e) => importExcel(e.target.files[0]));
  $("device-search").addEventListener("input", renderDeviceTable);

  $("btn-copy-line").addEventListener("click", copyLineText);
  $("btn-regen-line").addEventListener("click", renderLineText);
}

document.addEventListener("DOMContentLoaded", init);
