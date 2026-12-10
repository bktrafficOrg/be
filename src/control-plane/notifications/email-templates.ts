export interface EmailMessage {
  subject: string;
  text: string;
  html: string;
}

interface EmailContent {
  subject: string;
  category: string;
  heading: string;
  intro: string;
  details?: readonly [string, string][];
  code?: string;
  nextStep: string;
  note: string;
  link?: { label: string; url: string };
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderEmail({
  subject,
  category,
  heading,
  intro,
  details = [],
  code,
  nextStep,
  note,
  link,
}: EmailContent): EmailMessage {
  const detailRows = details
    .map(
      ([label, value]) =>
        `<tr>
          <th scope="row" style="padding:8px 12px;text-align:left;color:#475569;font-weight:400">${escapeHtml(label)}</th>
          <td style="padding:8px 12px;font-weight:600;overflow-wrap:anywhere">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join('');
  return {
    subject,
    text: [
      'BKTraffic Control Plane',
      heading,
      intro,
      ...(code ? [`Verification code: ${code}`] : []),
      ...details.map(([label, value]) => `${label}: ${value}`),
      nextStep,
      ...(link ? [`${link.label}: ${link.url}`] : []),
      note,
    ].join('\n\n'),
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#eef2f7;color:#17233c;font-family:Arial,Helvetica,sans-serif">
  <span style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(intro)}</span>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef2f7">
    <tr><td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #d9e2ed;border-radius:16px">
        <tr><td style="padding:22px 26px;background:#142544;color:#ffffff;border-radius:15px 15px 0 0">
          <div style="font-size:21px;font-weight:700">BKTraffic</div>
          <div style="margin-top:4px;color:#c9d6ea;font-size:13px">Control Plane</div>
        </td></tr>
        <tr><td style="padding:26px;font-size:15px;line-height:1.55">
          <p style="margin:0;color:#2155a3;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase">${escapeHtml(category)}</p>
          <h1 style="margin:8px 0 12px;font-size:25px;line-height:1.25">${escapeHtml(heading)}</h1>
          <p style="margin:0 0 18px">${escapeHtml(intro)}</p>
          ${
            code
              ? `<div style="margin:0 0 18px;padding:18px;background:#edf4ff;border:1px solid #cedfff;border-radius:10px;text-align:center">
            <div style="color:#364e75;font-size:13px">Verification code</div>
            <div style="color:#193e7b;font:700 32px/1.4 Consolas,monospace;letter-spacing:6px">${escapeHtml(code)}</div>
          </div>`
              : ''
          }
          ${detailRows ? `<table width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;background:#f2f6fb;border-radius:10px;font-size:14px">${detailRows}</table>` : ''}
          <p style="margin:0">${escapeHtml(nextStep)}</p>
          ${link ? `<p style="margin:18px 0 0"><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#2155a3;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700">${escapeHtml(link.label)}</a></p>` : ''}
        </td></tr>
        <tr><td style="padding:16px 26px;border-top:1px solid #e0e8f2;color:#475569;font-size:13px;line-height:1.5">
          ${escapeHtml(note)}
          <div style="margin-top:10px;font-weight:700">BKTraffic Control Plane</div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`,
  };
}

export function passwordResetEmail(code: string, minutes: number) {
  return renderEmail({
    subject: 'BKTraffic password reset',
    category: 'Account security',
    heading: 'Reset your password',
    intro:
      'We received a request to reset the password for your BKTraffic account.',
    code,
    nextStep: `Enter this code on the Reset Password page in the BKTraffic Console. It expires in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} and can be used once.`,
    note: 'Keep this code private. If you did not request a password reset, you can ignore this email.',
  });
}

export function subscriptionReviewEmail(
  email: string,
  userId: string,
  subscriptionId: string,
  planName: string,
) {
  return renderEmail({
    subject: `BKTraffic Control Plane - ${planName} Approval Requested`,
    category: 'Subscription review',
    heading: 'A subscription request needs review',
    intro: 'A user has requested a BKTraffic subscription.',
    details: [
      ['Requested plan', planName],
      ['Applicant', email],
      ['User ID', userId],
      ['Request ID', subscriptionId],
    ],
    nextStep:
      'Open Subscription Requests in the BKTraffic admin console to review the request and approve or decline it.',
    note: 'You received this notification because you are an active BKTraffic administrator.',
  });
}

export function subscriptionActivatedEmail(
  planName: string,
  maxAgentsAllowed: number,
) {
  return renderEmail({
    subject: `Welcome to BKTraffic Control Plane - ${planName} Activated`,
    category: 'Subscription active',
    heading: `Your ${planName} plan is active`,
    intro:
      'Your subscription is ready. You can now register edge agents and manage their routes in the BKTraffic Console.',
    details: [
      ['Current plan', planName],
      ['Edge agent quota', String(maxAgentsAllowed)],
    ],
    nextStep:
      'Sign in to the BKTraffic Console to review your quota or register an edge agent.',
    note: 'This is a confirmation of your BKTraffic subscription activation.',
  });
}

export function welcomeEmail(
  displayName: string | undefined,
  quota: number,
  dashboardUrl: string,
) {
  return renderEmail({
    subject: 'Welcome to BKTraffic',
    category: 'Account ready',
    heading: displayName ? `Welcome, ${displayName}!` : 'Welcome to BKTraffic!',
    intro: 'Your account is ready and your Free plan is active.',
    details: [
      ['Current plan', 'Free'],
      ['Edge agent quota', String(quota)],
    ],
    nextStep:
      'Open the dashboard to register an edge agent, manage its routes, or view the traffic map.',
    link: { label: 'Open BKTraffic dashboard', url: dashboardUrl },
    note: 'You received this email because a BKTraffic account was created with this address.',
  });
}
