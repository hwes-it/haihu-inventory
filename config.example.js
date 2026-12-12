// 海湖國小教室資訊設備盤點：網站設定
// 複製本檔為 config.js，填入 Supabase 專案的公開資訊後部署。
// 取得方式：Supabase Dashboard → Project Settings → API
//   SUPABASE_URL      = Project URL
//   SUPABASE_ANON_KEY = publishable key（或舊版 anon public key）
// 這兩個是公開金鑰，可以放在 GitHub Pages；
// 絕對不要填 service_role 金鑰或 Gemini 金鑰。
window.APP_CONFIG = {
  SUPABASE_URL: "https://lhvpaboydytfuummmnob.supabase.co",
  SUPABASE_ANON_KEY: "", // ← 填 publishable / anon key（公開金鑰）
  SCHOOL_DOMAIN: "mail.hwes.tyc.edu.tw",
};
