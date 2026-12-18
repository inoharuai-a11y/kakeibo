// =============================================================
// config.js … 自分の環境に合わせて書き換える設定
// （app.js は書き換えなくても動くように、変わる値はここに集めています）
// =============================================================

const CONFIG = {
  // ① Google Cloud で作った「OAuth クライアント ID」を貼る
  //    例: "1234567890-abcdefg.apps.googleusercontent.com"
  CLIENT_ID: "719369981229-q29j8lha4ud976h44k0nidfn1kat0eje.apps.googleusercontent.com",

  // ② スプレッドシートの ID
  //    スプレッドシートの URL
  //    https://docs.google.com/spreadsheets/d/【ここがID】/edit
  //    の【】の部分。今は大学アカウントにある「ハルの家計簿」の ID が入っています。
  //    個人の Gmail にコピーしたら、コピーのほうの ID に書き換えてください。
  SPREADSHEET_ID: "1BinWwdKWpUImJZojeztxPmC_YUTLC1Qa8ULYjL5EzBQ",

  // ③ 書き込むシート（タブ）の名前
  SHEET_NAME: "明細",

  // ④ 保存するときに「状態」列（G列）に入れる文字
  DEFAULT_STATUS: "確定",

  // ⑤ ボタンに並べる選択肢
  //    スプレッドシートのプルダウン（入力規則）と同じ文字にしておくこと。
  //    違う文字を入れると、シート側でプルダウンの警告（赤い三角）が出ます。
  EXPENSE_CATEGORIES: [
    "食費", "日用品", "買い物", "交通", "衣服・美容", "趣味・娯楽",
    "家電・ガジェット", "旅行", "通信・サブスク", "学業・文具", "チャージ",
    "その他", "未分類",
  ],
  INCOME_CATEGORIES: ["バイト代", "仕送り", "PayPay出金", "その他収入"],
  PAYMENT_METHODS: [
    "楽天カード", "PayPayカード", "エポスカード", "PayPay残高",
    "現金", "銀行振込", "ICOCA", "その他",
  ],
};
