import { readFileSync } from "node:fs";
import type { MailInlineImage } from "./mail.ts";

export const SIGN_IN_SUBJECT = "Your Baklot Studio sign-in code";

const INLINE: readonly MailInlineImage[] = [
  {
    contentId: "wordmark-light@baklot",
    filename: "wordmark-light@2x.png",
    contentType: "image/png",
    content: readFileSync(new URL("../../../packages/identity/email/wordmark-light@2x.png", import.meta.url)),
  },
  {
    contentId: "wordmark-dark@baklot",
    filename: "wordmark-dark@2x.png",
    contentType: "image/png",
    content: readFileSync(new URL("../../../packages/identity/email/wordmark-dark@2x.png", import.meta.url)),
  },
];

export function signInMail(code: string): { subject: string; text: string; html: string; inline: readonly MailInlineImage[] } {
  if (code.length !== 8 || !/^[0-9]{8}$/.test(code)) throw new Error("Sign-in code must contain eight digits");
  return {
    subject: SIGN_IN_SUBJECT,
    text: `Your Baklot Studio sign-in code is: ${code}\n\nThis code expires 10 minutes after it is issued. If you did not ask for it, you can ignore this email.\n`,
    html: `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>Your Baklot Studio sign-in code</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
:root { color-scheme: light dark; supported-color-schemes: light dark; }
body { margin: 0 !important; padding: 0 !important; width: 100% !important; -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
table, td { border-collapse: collapse; mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
img { border: 0; outline: none; text-decoration: none; -ms-interpolation-mode: bicubic; }
@media (max-width: 480px) {
  .bk-pad { padding-left: 20px !important; padding-right: 20px !important; }
  .bk-code { font-size: 30px !important; line-height: 38px !important; letter-spacing: 4px !important; }
}
@media (prefers-color-scheme: dark) {
  .bk-ground { background-color: #05070b !important; }
  .bk-ink { color: #eeeae3 !important; }
  .bk-ink-2 { color: #dbd6cd !important; }
  .bk-slate { background-color: #f1ece2 !important; }
  .bk-code { color: #111318 !important; }
  .bk-wm-light { display: none !important; }
  .bk-wm-dark { display: block !important; max-height: none !important; overflow: visible !important; }
}
</style>
</head>
<body class="bk-ground" style="margin:0;padding:0;background-color:#f1ece2;">
<table role="presentation" class="bk-ground" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#f1ece2;">
<tr>
<td align="center" style="padding:40px 12px 48px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr>
<td class="bk-pad" style="padding:0 28px;">
<img class="bk-wm-light" src="cid:wordmark-light@baklot" width="125" height="40" alt="Baklot" style="display:block;width:125px;height:40px;border:0;font-family:'Atkinson Hyperlegible Next',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:40px;font-weight:700;color:#111318;">
<!--[if !mso]><!--><div class="bk-wm-dark" style="display:none;max-height:0;overflow:hidden;mso-hide:all;"><img src="cid:wordmark-dark@baklot" width="125" height="40" alt="Baklot" style="display:block;width:125px;height:40px;border:0;font-family:'Atkinson Hyperlegible Next',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:24px;line-height:40px;font-weight:700;color:#eeeae3;"></div><!--<![endif]-->
</td>
</tr>
<tr>
<td class="bk-pad" style="padding:18px 28px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;">
<tr>
<td width="33%" height="3" style="height:3px;font-size:3px;line-height:3px;mso-line-height-rule:exactly;background-color:#f2a65a;">&nbsp;</td>
<td width="34%" height="3" style="height:3px;font-size:3px;line-height:3px;mso-line-height-rule:exactly;background-color:#db64c8;">&nbsp;</td>
<td width="33%" height="3" style="height:3px;font-size:3px;line-height:3px;mso-line-height-rule:exactly;background-color:#56c8de;">&nbsp;</td>
</tr>
</table>
</td>
</tr>
<tr>
<td class="bk-pad bk-ink" style="padding:32px 28px 14px;font-family:'Atkinson Hyperlegible Next',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:19px;line-height:28px;font-weight:700;color:#111318;">Your Baklot Studio sign-in code is:</td>
</tr>
<tr>
<td class="bk-pad" style="padding:0 28px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0">
<tr>
<td class="bk-slate" style="padding:16px 26px;background-color:#05070b;border-radius:12px;">
<span class="bk-code" style="display:inline-block;font-family:'Atkinson Hyperlegible Mono','SF Mono',SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:36px;line-height:44px;font-weight:700;letter-spacing:6px;color:#f1ece2;-webkit-user-select:all;user-select:all;">${code}</span>
</td>
</tr>
</table>
</td>
</tr>
<tr>
<td class="bk-pad bk-ink-2" style="padding:24px 28px 0;font-family:'Atkinson Hyperlegible Next',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:25px;color:#3b3d42;">This code expires 10 minutes after it is issued. If you did not ask for it, you can ignore this email.</td>
</tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td>
</tr>
</table>
</body>
</html>
`,
    inline: INLINE,
  };
}
