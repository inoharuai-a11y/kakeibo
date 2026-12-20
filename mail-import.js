// =============================================================
// mail-import.js … カード会社のメールを読んで、明細に入れる
//
// 流れ
//   1. Gmail（inoharuai@gmail.com）から、Outlook が転送したお知らせメールを探す
//   2. まだ読んでいないメールだけ本文を読み、日付・利用先・金額を取り出す
//   3. 明細と照らし合わせて
//        ・楽天の速報        → 「未確定」の行を足す（利用先はまだわからない）
//        ・楽天の確定版      → 同じ日付と金額の「未確定」行を書き換える（なければ足す）
//        ・PayPayカード／エポス → 足す
//        ・PayPay の出金     → 「振替」として足す（自分の銀行へ移しただけ。収入にも支出にも数えない）
//      同じ日付・金額・支払方法の行がもうあれば、足さない（二重にしない）
//   4. 読んだメールの ID を「取込記録」タブに書く（次からは読まない）
//
//   I 列（重複チェック）は数式なので、A〜H 列だけを書きます。
// =============================================================
"use strict";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const LAST_IMPORT_KEY = "kakeibo.lastImport"; // 最後に自動で読んだ時刻

// -------------------------------------------------------------
// 1. Gmail を読む
// -------------------------------------------------------------

async function callGmail(path) {
  const token = getToken();
  if (!token) throw new NeedLoginError();
  const res = await fetch(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    throw new NeedLoginError();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || "";
    if (res.status === 403 && /insufficient/i.test(msg)) {
      // メールを読む許可がないまま前にログインしていた
      localStorage.removeItem(TOKEN_KEY);
      throw new NeedLoginError("メールを読む許可が足りません。もう一度ログインして、Gmail のチェックも入れてください。");
    }
    if (res.status === 403 && /has not been used|disabled/i.test(msg)) {
      throw new Error("Gmail API が有効になっていません（Google Cloud で有効にしてください）");
    }
    throw new Error(`Gmail エラー ${res.status}: ${msg}`);
  }
  return data;
}

// 条件に合うメールの ID を全部集める
async function listMessageIds(query) {
  const ids = [];
  let pageToken = "";
  do {
    const q = new URLSearchParams({ q: query, maxResults: "100" });
    if (pageToken) q.set("pageToken", pageToken);
    const data = await callGmail(`/messages?${q}`);
    for (const m of data.messages || []) ids.push(m.id);
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return ids;
}

// base64url の文字列を、メールの文字コードで文字にする
function decodeBody(data, charset) {
  const bin = atob(data.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch (_) {
    return new TextDecoder("utf-8").decode(bytes); // 知らない文字コードのとき
  }
}

const headerOf = (part, name) => {
  const h = (part.headers || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
};

// HTML のメールを、行の区切りを残した文字にする
function htmlToText(html) {
  const withBreaks = html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, "\n");
  const doc = new DOMParser().parseFromString(withBreaks, "text/html");
  return doc.body ? doc.body.textContent : withBreaks;
}

// メールの本文を取り出す（text/plain があればそれ、なければ HTML から）
function bodyText(payload) {
  const plain = [];
  const html = [];
  (function walk(part) {
    const type = (part.mimeType || "").toLowerCase();
    if (part.body && part.body.data) {
      const m = headerOf(part, "Content-Type").match(/charset="?([^";\s]+)/i);
      const text = decodeBody(part.body.data, m ? m[1] : "utf-8");
      if (type === "text/plain") plain.push(text);
      if (type === "text/html") html.push(htmlToText(text));
    }
    for (const p of part.parts || []) walk(p);
  })(payload);
  return plain.length ? plain.join("\n") : html.join("\n");
}

async function readMessage(id) {
  const data = await callGmail(`/messages/${id}?format=full`);
  // 送られた日時は、元のメールの Date ヘッダー（転送で Gmail に届いた日時ではなく）
  const sent = Date.parse(headerOf(data.payload || {}, "Date"));
  return {
    id,
    time: Number.isFinite(sent) ? sent : Number(data.internalDate || 0),
    subject: headerOf(data.payload || {}, "Subject"),
    text: bodyText(data.payload || {}),
  };
}

// -------------------------------------------------------------
// 2. メールの中身を読み取る
// -------------------------------------------------------------

// 半角カナ→全角、全角英数→半角 などをそろえて、空の行を消す
function cleanText(text) {
  return text
    .normalize("NFKC")
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => `${y}/${pad2(m)}/${pad2(d)}`;
const yenNumber = (s) => Number(String(s).replace(/[^\d]/g, ""));

// 利用先の名前から、明細に書く名前とカテゴリを決める（config.js の MERCHANT_RULES）
function classify(rawName) {
  const key = rawName.normalize("NFKC").toUpperCase();
  for (const [words, name, category] of CONFIG.MERCHANT_RULES) {
    const hit = words.split("|").some((w) => key.includes(w.normalize("NFKC").toUpperCase()));
    if (hit) return { name, category, known: true };
  }
  return { name: rawName, category: "未分類", known: false };
}

// 1通のメールから、明細に入れる候補を取り出す。関係ないメールなら空の配列
//   kind: "quick"（楽天の速報）/ "final"（確定したもの）/ "transfer"（PayPay 出金）
function parseMail(subject, rawText) {
  const text = cleanText(`${subject}\n${rawText}`);
  const items = [];

  // 楽天カード 速報版: 「2026/12/17 本人 3,960 円」
  if (/楽天カード/.test(text) && /速報/.test(text)) {
    for (const m of text.matchAll(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(?:本人|家族)\s+([\d,]+)\s*円/g)) {
      items.push({ kind: "quick", date: ymd(m[1], m[2], m[3]), amount: yenNumber(m[4]), payment: "楽天カード" });
    }
    return items;
  }

  // 楽天カード 確定版: 「2026/12/12 ファミリ-マ-トイマヅナカサンチ 639 円」
  if (/楽天カード/.test(text) && /確定版|ご利用先/.test(text)) {
    for (const m of text.matchAll(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s+([^\n]+?)\s+([\d,]+)\s*円/g)) {
      if (/^(本人|家族)$/.test(m[4])) continue;
      items.push({ kind: "final", date: ymd(m[1], m[2], m[3]), place: m[4], amount: yenNumber(m[5]), payment: "楽天カード" });
    }
    return items;
  }

  // PayPayカード 利用速報: 利用先 / 2026年12月13日 16:46 / 1,176円
  if (/PayPayカード/.test(text) && /利用速報/.test(text)) {
    for (const m of text.matchAll(/([^\n]+)\n(\d{4})年(\d{1,2})月(\d{1,2})日\s*\d{1,2}:\d{2}\n([\d,]+)円/g)) {
      items.push({ kind: "final", date: ymd(m[2], m[3], m[4]), place: m[1], amount: yenNumber(m[5]), payment: "PayPayカード" });
    }
    return items;
  }

  // エポスカード: ご利用日時:2026年11月06日12:49 / ご利用場所:XXX / ご利用金額:10,000円
  if (/エポスカード/.test(text) && /ご利用金額/.test(text)) {
    const d = text.match(/ご利用日時:\s*(\d{4})年(\d{1,2})月(\d{1,2})日/);
    const p = text.match(/ご利用場所:\s*([^\n]+)/);
    const a = text.match(/ご利用金額:\s*([\d,]+)円/);
    if (d && a) {
      items.push({ kind: "final", date: ymd(d[1], d[2], d[3]), place: p ? p[1] : "（利用先不明）", amount: yenNumber(a[1]), payment: "エポスカード" });
    }
    return items;
  }

  // PayPay 出金: 2026年11月23日 17時53分25秒 / 5000円
  if (/出金が完了しました/.test(text)) {
    const m = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s*\d{1,2}時\d{1,2}分[\s\S]*?([\d,]+)円/);
    if (m) items.push({ kind: "transfer", date: ymd(m[1], m[2], m[3]), amount: yenNumber(m[4]), payment: "PayPay残高" });
    return items;
  }

  return items;
}

// -------------------------------------------------------------
// 3. 明細と照らし合わせる
// -------------------------------------------------------------

// シートの日付（通し番号）を "2026/12/14" にする
function toYMD(value) {
  if (typeof value === "number") {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
    return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const m = String(value).match(/(\d{4})\D(\d{1,2})\D(\d{1,2})/);
  return m ? ymd(m[1], m[2], m[3]) : "";
}

// 明細の A〜H 列を読んで、扱いやすい形にする
async function readLedger() {
  const q = new URLSearchParams({ valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" });
  const data = await callSheets(`/values/${rangeOf("A2:H")}?${q}`);
  return (data.values || []).map((v, i) => ({
    row: i + 2, // シートの行番号
    date: toYMD(v[0]),
    amount: toNumber(v[3]),
    payment: v[4] || "",
    status: v[6] || "",
    values: [...v, "", "", "", "", "", "", "", ""].slice(0, 8),
  }));
}

const MEMO_QUICK = "メールから（楽天の速報）。確定のお知らせが来たら自動で書き換わります";
const MEMO_MAIL = "メールから取りこみ";
const MEMO_TRANSFER = "自分の銀行口座へ移しただけ（収入にも支出にも数えない）";
const MEMO_UNKNOWN = "メールから取りこみ。知らない利用先なのでカテゴリを選んでね";

// 1通分の候補を明細に反映する（まだシートには書かず、ledger と changes を更新するだけ）
function applyItems(items, ledger, changes) {
  const used = new Set(); // このメールの中で、もう対応させた行（同じ日に同じ金額を2回使ったとき用）
  const findRow = (it, preferStatus) => {
    const same = ledger.filter((r) => !used.has(r) && r.date === it.date && r.amount === it.amount && r.payment === it.payment);
    return same.find((r) => r.status === preferStatus) || same[0];
  };
  const results = [];

  for (const it of items) {
    if (!it.date || !it.amount) continue;
    const found = findRow(it, "未確定");

    if (it.kind === "final") {
      const c = classify(it.place);
      const status = c.known ? "確定" : "要確認";
      const memo = c.known ? MEMO_MAIL : MEMO_UNKNOWN;
      if (found && found.status === "未確定") {
        // 速報で入れた行を書き換える
        used.add(found);
        found.status = status;
        found.values[1] = asText(c.name);
        found.values[2] = c.category;
        found.values[6] = status;
        found.values[7] = memo;
        if (found.row) changes.updates.set(found.row, found);
        results.push(`書き換え ${it.date} ${c.name} ¥${it.amount.toLocaleString("ja-JP")}`);
      } else if (found) {
        used.add(found); // もう入っている
      } else {
        const r = newRow([it.date, asText(c.name), c.category, it.amount, it.payment, "支出", status, memo]);
        ledger.push(r);
        used.add(r);
        changes.appends.push(r);
        results.push(`追加 ${it.date} ${c.name} ¥${it.amount.toLocaleString("ja-JP")}${c.known ? "" : "（要確認）"}`);
      }
    } else if (it.kind === "quick") {
      if (found) { used.add(found); continue; }
      const r = newRow([it.date, "（利用先不明）", "未分類", it.amount, it.payment, "支出", "未確定", MEMO_QUICK]);
      ledger.push(r);
      used.add(r);
      changes.appends.push(r);
      results.push(`追加 ${it.date} 楽天カード速報 ¥${it.amount.toLocaleString("ja-JP")}（未確定）`);
    } else if (it.kind === "transfer") {
      if (found) { used.add(found); continue; }
      const r = newRow([it.date, "PayPay残高から出金", "PayPay出金", it.amount, it.payment, "振替", "確定", MEMO_TRANSFER]);
      ledger.push(r);
      used.add(r);
      changes.appends.push(r);
      results.push(`追加 ${it.date} PayPay出金（振替） ¥${it.amount.toLocaleString("ja-JP")}`);
    }
  }
  return results;
}

function newRow(values) {
  return { row: null, date: values[0], amount: values[3], payment: values[4], status: values[6], values };
}

// -------------------------------------------------------------
// 4. 取込記録タブ（読んだメールの ID）
// -------------------------------------------------------------

const logRange = (a1) => encodeURIComponent(`'${CONFIG.MAIL_IMPORT.LOG_SHEET_NAME}'!${a1}`);

async function ensureLogSheet() {
  const info = await callSheets("?fields=sheets.properties.title");
  const titles = (info.sheets || []).map((s) => s.properties.title);
  if (titles.includes(CONFIG.MAIL_IMPORT.LOG_SHEET_NAME)) return;
  await callSheets(":batchUpdate", {
    method: "POST",
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: CONFIG.MAIL_IMPORT.LOG_SHEET_NAME } } }] }),
  });
  await callSheets(`/values/${logRange("A1:D1")}?valueInputOption=RAW`, {
    method: "PUT",
    body: JSON.stringify({ values: [["読んだ日時", "GmailのメッセージID", "件名", "結果"]] }),
  });
}

async function readDoneIds() {
  const data = await callSheets(`/values/${logRange("B2:B")}`);
  return new Set((data.values || []).map((v) => v[0]));
}

// -------------------------------------------------------------
// 5. まとめて実行
// -------------------------------------------------------------

async function importFromMail({ auto = false } = {}) {
  const button = $("importButton");
  const list = $("importList");
  button.disabled = true;
  $("importNote").textContent = "メールを探しています…";

  try {
    await ensureLogSheet();
    const done = await readDoneIds();
    const ids = (await listMessageIds(CONFIG.MAIL_IMPORT.QUERY)).filter((id) => !done.has(id));
    if (!ids.length) {
      $("importNote").textContent = "新しいお知らせメールはありません。";
      localStorage.setItem(LAST_IMPORT_KEY, String(Date.now()));
      return;
    }

    $("importNote").textContent = `${ids.length} 通を読んでいます…`;
    const mails = [];
    for (const id of ids) mails.push(await readMessage(id));
    mails.sort((a, b) => a.time - b.time); // 古い順（速報 → 確定版 の順に処理するため）

    const ledger = await readLedger();
    const changes = { updates: new Map(), appends: [] };
    const results = [];
    const logRows = [];
    const now = new Date().toLocaleString("ja-JP");
    const start = new Date(`${CONFIG.MAIL_IMPORT.START_DATE}T00:00:00+09:00`).getTime();
    for (const mail of mails) {
      if (mail.time < start) {
        logRows.push([now, mail.id, mail.subject, `${CONFIG.MAIL_IMPORT.START_DATE} より前のメールなので読まない`]);
        continue;
      }
      const items = parseMail(mail.subject, mail.text);
      const lines = applyItems(items, ledger, changes);
      results.push(...lines);
      const note = items.length ? (lines.length ? lines.join(" / ") : "もう入っていた") : "家計簿に関係ないメール";
      logRows.push([now, mail.id, mail.subject, note]);
    }

    // シートに書く: 書き換え → 追加 → 取込記録
    if (changes.updates.size) {
      const data = [...changes.updates.values()].map((r) => ({
        range: `'${CONFIG.SHEET_NAME}'!A${r.row}:H${r.row}`,
        values: [r.values],
      }));
      await callSheets("/values:batchUpdate", {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "USER_ENTERED", data }),
      });
    }
    if (changes.appends.length) {
      const q = new URLSearchParams({ valueInputOption: "USER_ENTERED", insertDataOption: "OVERWRITE" });
      await callSheets(`/values/${rangeOf("A:H")}:append?${q}`, {
        method: "POST",
        body: JSON.stringify({ values: changes.appends.map((r) => r.values) }),
      });
    }
    const q = new URLSearchParams({ valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" });
    await callSheets(`/values/${logRange("A:D")}:append?${q}`, {
      method: "POST",
      body: JSON.stringify({ values: logRows }),
    });
    localStorage.setItem(LAST_IMPORT_KEY, String(Date.now()));

    list.innerHTML = "";
    for (const line of results) {
      const li = document.createElement("li");
      li.textContent = line;
      list.append(li);
    }
    $("importNote").textContent = results.length
      ? `${mails.length} 通を読んで、${results.length} 件を明細に入れました。`
      : `${mails.length} 通を読みました。新しく入れるものはありませんでした。`;
    if (results.length) loadSummary();
  } catch (err) {
    if (err instanceof NeedLoginError) {
      $("importNote").textContent = err.message || "ログインすると、メールを読めます。";
      updateLoginUI();
    } else {
      $("importNote").textContent = err.message;
    }
  } finally {
    button.disabled = false;
  }
}

// ページを開いたとき: ログイン中で、前回から30分以上たっていれば自動で読む
function initMailImport() {
  $("importButton").addEventListener("click", () => importFromMail());
  if (!getToken()) { $("importNote").textContent = "ログインすると、メールを読めます。"; return; }
  const last = Number(localStorage.getItem(LAST_IMPORT_KEY) || 0);
  if (Date.now() - last > 30 * 60 * 1000) importFromMail({ auto: true });
  else $("importNote").textContent = `前回読んだのは ${new Date(last).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}`;
}

initMailImport();
