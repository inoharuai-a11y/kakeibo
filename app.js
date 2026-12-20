// =============================================================
// app.js … ログインと、スプレッドシートへの読み書き
//
// 全体の流れ
//   1. 「ログイン」で Google のログイン画面へ移動する
//   2. ログインが終わると、Google が URL の # のうしろに
//      「アクセストークン」（1時間だけ使える合い言葉）を付けてこのページに戻す
//   3. そのトークンを付けて Google Sheets API を呼び、明細に1行足す／読む
// =============================================================
"use strict";

// スプレッドシートの読み書き と Gmail を読むだけ の権限（スペース区切り）
const SCOPE = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/gmail.readonly",
].join(" ");
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

// ブラウザに覚えておくもの（localStorage のキー名）
const TOKEN_KEY = "kakeibo.token";          // アクセストークンと期限
const STATE_KEY = "kakeibo.oauthState";     // なりすまし防止の合い言葉
const DRAFT_KEY = "kakeibo.draft";          // ログインに行く前の入力途中の内容
const LAST_PAYMENT_KEY = "kakeibo.lastPayment"; // 最後に使った支払方法

const $ = (id) => document.getElementById(id);

// -------------------------------------------------------------
// 1. ログイン（OAuth 2.0 のリダイレクト方式）
// -------------------------------------------------------------

// Google から戻ってくる先の URL。Google Cloud に登録したものと完全に同じでないとエラーになる
// 例: http://127.0.0.1:5500/  や  https://ユーザー名.github.io/kakeibo/
function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, "");
}

function isConfigured() {
  return CONFIG.CLIENT_ID && !CONFIG.CLIENT_ID.startsWith("ここに");
}

function startLogin() {
  saveDraft(); // 移動するとページが消えるので、入力中の内容を退避
  const state = crypto.randomUUID();
  localStorage.setItem(STATE_KEY, state);
  const params = new URLSearchParams({
    client_id: CONFIG.CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "token", // サーバーなしで、トークンを直接受け取る方式
    scope: SCOPE,
    include_granted_scopes: "true",
    state,
  });
  location.href = `${AUTH_URL}?${params}`;
}

// Google から戻ってきたとき、URL の # 以降からトークンを取り出す
// 戻ってきた URL の例: .../#state=...&access_token=ya29...&expires_in=3599&...
function handleRedirectFromGoogle() {
  if (!location.hash.includes("access_token") && !location.hash.includes("error")) return;

  const p = new URLSearchParams(location.hash.slice(1));
  // URL からトークンを消しておく（画面に残らないように）
  history.replaceState(null, "", location.pathname + location.search);

  const expectedState = localStorage.getItem(STATE_KEY);
  localStorage.removeItem(STATE_KEY);

  if (p.get("error")) {
    showMessage(`ログインできませんでした（${p.get("error")}）`, "error");
    return;
  }
  if (!expectedState || p.get("state") !== expectedState) {
    showMessage("ログインの確認に失敗しました。もう一度ログインしてください。", "error");
    return;
  }
  const expiresIn = Number(p.get("expires_in") || 3600);
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    token: p.get("access_token"),
    expiresAt: Date.now() + (expiresIn - 60) * 1000, // 1分早めに期限切れ扱い
  }));
  showMessage("ログインしました。", "ok");
}

function getToken() {
  try {
    const saved = JSON.parse(localStorage.getItem(TOKEN_KEY));
    if (saved && saved.expiresAt > Date.now()) return saved.token;
  } catch (_) { /* 壊れていたら無視 */ }
  return null;
}

function logout() {
  localStorage.removeItem(TOKEN_KEY);
  updateLoginUI();
  clearSummary("ログインすると表示されます");
}

// -------------------------------------------------------------
// 2. Google Sheets API
// -------------------------------------------------------------

class NeedLoginError extends Error {} // ログインし直しが必要なとき

// 範囲の書き方: '明細'!A:H  … シート名を ' ' で囲むと日本語名でも確実
function rangeOf(a1) {
  return encodeURIComponent(`'${CONFIG.SHEET_NAME}'!${a1}`);
}

async function callSheets(path, options = {}) {
  const token = getToken();
  if (!token) throw new NeedLoginError();

  const res = await fetch(`${SHEETS_API}/${CONFIG.SPREADSHEET_ID}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  if (res.status === 401) { // トークンの期限切れなど
    localStorage.removeItem(TOKEN_KEY);
    throw new NeedLoginError();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(explainApiError(res.status, data));
  return data;
}

// API のエラーを、何を直せばいいかわかる日本語にする
function explainApiError(status, data) {
  const msg = (data.error && data.error.message) || "";
  if (status === 403 && /has not been used|disabled/i.test(msg)) {
    return "Google Sheets API が有効になっていません（Google Cloud で有効にしてください）";
  }
  if (status === 403) {
    return "このアカウントではスプレッドシートを編集できません（ログインしたアカウントを確認してください）";
  }
  if (status === 404) return "スプレッドシートが見つかりません（config.js の SPREADSHEET_ID を確認してください）";
  if (status === 400 && /parse range/i.test(msg)) {
    return `「${CONFIG.SHEET_NAME}」シートが見つかりません（config.js の SHEET_NAME を確認してください）`;
  }
  return `エラー ${status}: ${msg}`;
}

// 明細のいちばん下に1行足す
//   A:H を指定するのは、I列「重複チェック」が数式（ARRAYFORMULA）なので、さわらないため
//   insertDataOption=OVERWRITE … 行を挿入せず、下の空いている行に書く（書式や入力規則がそのまま使える）
//   valueInputOption=USER_ENTERED … 手で打ったのと同じ扱い（"2026/12/14" が日付になる）
async function appendRow(row) {
  const q = new URLSearchParams({ valueInputOption: "USER_ENTERED", insertDataOption: "OVERWRITE" });
  const data = await callSheets(`/values/${rangeOf("A:H")}:append?${q}`, {
    method: "POST",
    body: JSON.stringify({ values: [row] }),
  });
  return data.updates && data.updates.updatedRange; // 例: '明細'!A88:H88
}

// 明細の A〜F 列（日付〜収入/支出）を読む
//   UNFORMATTED_VALUE + SERIAL_NUMBER … 「1,226」ではなく 1226、日付は通し番号で受け取る
async function readRows() {
  const q = new URLSearchParams({ valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" });
  const data = await callSheets(`/values/${rangeOf("A2:F")}?${q}`);
  return data.values || [];
}

// -------------------------------------------------------------
// 3. 今月のまとめ（月別まとめシートの SUMIFS と同じ計算）
// -------------------------------------------------------------

// スプレッドシートの日付（1899/12/30 からの日数）を "2026-12" の形にする
function yearMonthOf(value) {
  if (typeof value === "number") {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
    return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`;
  }
  const m = String(value).match(/(\d{4})\D(\d{1,2})/); // 文字で入っていた場合 "2026/12/14"
  return m ? `${Number(m[1])}-${Number(m[2])}` : null;
}

function toNumber(value) {
  if (typeof value === "number") return value;
  const n = Number(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

async function loadSummary() {
  const now = new Date();
  const thisMonth = `${now.getFullYear()}-${now.getMonth() + 1}`;
  $("summaryTitle").textContent = `${now.getMonth() + 1}月`;

  if (!getToken()) { clearSummary("ログインすると表示されます"); return; }
  $("summaryNote").textContent = "読み込み中…";

  try {
    const rows = await readRows();
    let income = 0;
    let expense = 0;
    for (const [date, , , amount, , type] of rows) {
      if (yearMonthOf(date) !== thisMonth) continue;
      if (type === "収入") income += toNumber(amount);
      if (type === "支出") expense += toNumber(amount);
    }
    const balance = income - expense;
    $("sumIncome").textContent = yen(income);
    $("sumExpense").textContent = yen(expense);
    $("sumBalance").textContent = yen(balance);
    $("sumBalance").classList.toggle("minus", balance < 0);
    $("summaryNote").textContent = `明細 ${rows.length} 件から計算`;
  } catch (err) {
    if (err instanceof NeedLoginError) { updateLoginUI(); clearSummary("もう一度ログインしてください"); return; }
    clearSummary(err.message);
  }
}

function clearSummary(note) {
  for (const id of ["sumIncome", "sumExpense", "sumBalance"]) $(id).textContent = "—";
  $("summaryNote").textContent = note;
}

const yen = (n) => `¥${n.toLocaleString("ja-JP")}`;

// -------------------------------------------------------------
// 4. 入力フォーム
// -------------------------------------------------------------

// プルダウン（<select>）に選択肢を入れる。
// 先頭は value が空の「選んでください」。selected が選択肢にあれば、それを選んでおく
function renderSelect(id, options, selected) {
  const select = $(id);
  select.innerHTML = "";
  select.append(new Option("選んでください", ""));
  for (const option of options) select.append(new Option(option, option));
  select.value = options.includes(selected) ? selected : "";
}

const checkedValue = (name) => {
  const el = document.querySelector(`input[name="${name}"]:checked`);
  return el ? el.value : "";
};

function setChecked(name, value) {
  const el = [...document.querySelectorAll(`input[name="${name}"]`)].find((e) => e.value === value);
  if (el) el.checked = true;
}

// 収入／支出を切り替えたとき: カテゴリの選択肢と色、支払方法の見出しを変える
function onTypeChange() {
  const type = checkedValue("type");
  const categories = type === "収入" ? CONFIG.INCOME_CATEGORIES : CONFIG.EXPENSE_CATEGORIES;
  renderSelect("category", categories, $("category").value);
  document.body.classList.toggle("type-income", type === "収入");
  document.body.classList.toggle("type-expense", type !== "収入");
  $("paymentLabel").textContent = type === "収入" ? "受け取り方" : "支払方法";
}

// <input type="date"> の値（"2026-12-14"）用に、今日の日付を作る
function todayISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 先頭が = + - @ の文字は、シートで数式とみなされるので ' を付けて文字のままにする
const asText = (s) => (/^[=+\-@]/.test(s) ? `'${s}` : s);

function readForm() {
  return {
    date: $("date").value,
    type: checkedValue("type"),
    amount: $("amount").value,
    category: $("category").value,
    payment: $("payment").value,
    place: $("place").value.trim(),
    memo: $("memo").value.trim(),
  };
}

function fillForm(f) {
  if (f.date) $("date").value = f.date;
  if (f.type) { setChecked("type", f.type); onTypeChange(); }
  $("amount").value = f.amount || "";
  if (f.category) $("category").value = f.category;
  if (f.payment) $("payment").value = f.payment;
  $("place").value = f.place || "";
  $("memo").value = f.memo || "";
}

function saveDraft() {
  localStorage.setItem(DRAFT_KEY, JSON.stringify(readForm()));
}

function restoreDraft() {
  const raw = localStorage.getItem(DRAFT_KEY);
  localStorage.removeItem(DRAFT_KEY);
  if (!raw) return false;
  try {
    const draft = JSON.parse(raw);
    fillForm(draft);
    return Boolean(draft.amount);
  } catch (_) { return false; }
}

async function onSubmit(event) {
  event.preventDefault();
  const f = readForm();

  // 入力チェック
  const amount = Number(f.amount.replace(/[,，¥円\s]/g, "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)));
  if (!f.date) return showMessage("日付を入れてください", "error");
  if (!Number.isInteger(amount) || amount <= 0) return showMessage("金額を数字で入れてください", "error");
  if (!f.category) return showMessage("カテゴリを選んでください", "error");
  if (!f.payment) return showMessage(`${$("paymentLabel").textContent}を選んでください`, "error");

  if (!isConfigured()) return showMessage("先に config.js にクライアントIDを入れてください", "error");
  if (!getToken()) { startLogin(); return; } // 入力内容は退避してからログインへ

  // 明細の列: A日付 B内容 C カテゴリ D金額 E支払方法 F収入/支出 G状態 Hメモ
  const row = [
    f.date.replaceAll("-", "/"),
    asText(f.place),
    f.category,
    amount,
    f.payment,
    f.type,
    CONFIG.DEFAULT_STATUS,
    asText(f.memo),
  ];

  const button = $("saveButton");
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    const range = await appendRow(row);
    const line = range && range.match(/!A(\d+)/);
    showMessage(`保存しました${line ? `（明細 ${line[1]} 行目）` : ""}`, "ok");
    localStorage.setItem(LAST_PAYMENT_KEY, f.payment);
    // 続けて入れやすいように、金額・内容・メモ・カテゴリだけ空にする
    $("amount").value = "";
    $("place").value = "";
    $("memo").value = "";
    $("category").value = "";
    loadSummary();
  } catch (err) {
    if (err instanceof NeedLoginError) {
      showMessage("ログインの期限が切れました。ログインし直すと、入力した内容は残ります。", "error");
      saveDraft();
      updateLoginUI();
    } else {
      showMessage(err.message, "error");
    }
  } finally {
    button.disabled = false;
    updateLoginUI();
  }
}

// -------------------------------------------------------------
// 5. 画面の表示
// -------------------------------------------------------------

function showMessage(text, kind) {
  const el = $("message");
  el.textContent = text;
  el.className = `message ${kind || ""}`;
}

function updateLoginUI() {
  const loggedIn = Boolean(getToken());
  $("loginButton").hidden = loggedIn || !isConfigured();
  $("logoutButton").hidden = !loggedIn;
  $("saveButton").textContent = loggedIn ? "保存" : "Googleにログインして保存";
}

// -------------------------------------------------------------
// 6. はじめに1回だけ動く処理
// -------------------------------------------------------------

function init() {
  // 設定がまだなら案内を出す
  if (!isConfigured()) {
    $("setupNotice").hidden = false;
    $("redirectUriText").textContent = redirectUri();
  }

  handleRedirectFromGoogle();

  // 初期値: 今日の日付・支出・前回の支払方法
  $("date").value = todayISO();
  renderSelect("payment", CONFIG.PAYMENT_METHODS, localStorage.getItem(LAST_PAYMENT_KEY));
  onTypeChange();

  // ログイン前に入力していた内容があれば戻す
  if (restoreDraft() && getToken()) {
    showMessage("ログインしました。内容を確かめて「保存」を押してください。", "ok");
  }

  // ボタンなどの動きを登録
  document.querySelectorAll('input[name="type"]').forEach((el) => el.addEventListener("change", onTypeChange));
  $("entryForm").addEventListener("submit", onSubmit);
  $("loginButton").addEventListener("click", startLogin);
  $("logoutButton").addEventListener("click", logout);
  $("reloadButton").addEventListener("click", loadSummary);

  updateLoginUI();
  loadSummary();
}

init();
