// 海湖國小教室資訊設備盤點：網站設定
// 部署前填入 Supabase 專案的公開資訊（Project Settings → API）：
//   SUPABASE_URL      = Project URL
//   SUPABASE_ANON_KEY = publishable key（或舊版 anon public key）
// 只能填公開金鑰；絕對不要填 service_role 金鑰或 Gemini 金鑰。
// 未填時網站會顯示設定提示，不會顯示假資料。
window.APP_CONFIG = {
  SUPABASE_URL: "https://lhvpaboydytfuummmnob.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_JvYafVHS9WXZ2itjtytn4A_I7YOn13X", // publishable key（公開金鑰）
  SCHOOL_DOMAIN: "mail.hwes.tyc.edu.tw",
};
