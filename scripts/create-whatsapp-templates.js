#!/usr/bin/env node
// Creates the 4 WhatsApp message templates in Twilio's Content API and submits them to WhatsApp (Meta) for approval.
// Usage: TWILIO_ACCOUNT_SID=AC... TWILIO_AUTH_TOKEN=... node scripts/create-whatsapp-templates.js
// Then copy the printed HX... SIDs into Railway variables. Approval usually takes minutes to a day.
const SID = process.env.TWILIO_ACCOUNT_SID, TOKEN = process.env.TWILIO_AUTH_TOKEN;
if (!SID || !TOKEN) { console.error('Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN'); process.exit(1); }
const auth = 'Basic ' + Buffer.from(`${SID}:${TOKEN}`).toString('base64');

const templates = [
  {
    env: 'TWILIO_WA_TEMPLATE_CONFIRM', name: 'jobfair_queue_confirm',
    body: 'Hi {{1}}, your {{2}} queue number is {{3}}. Queues: {{4}}. We will message you when it is your turn. Track your queue here: {{5}} Thank you.',
    variables: { 1: 'Tan Wei Ming', 2: 'Career Fair', 3: '0427', 4: 'Merlion Bank (Booth A03): 4 ahead; Lion City Healthcare (Booth A02): 1 ahead', 5: 'https://example.com/t/abc123' },
  },
  {
    env: 'TWILIO_WA_TEMPLATE_CALLED', name: 'jobfair_queue_your_turn',
    body: 'Queue number {{1}}: it is your turn at {{2}}. Please proceed to the booth now.',
    variables: { 1: '0427', 2: 'Merlion Bank (Booth A03)' },
  },
  {
    env: 'TWILIO_WA_TEMPLATE_RECALL', name: 'jobfair_queue_reminder',
    body: 'Reminder for queue number {{1}}: {{2}} is calling you now. Please proceed to the booth, or your number may be marked as missed.',
    variables: { 1: '0427', 2: 'Merlion Bank (Booth A03)' },
  },
  {
    env: 'TWILIO_WA_TEMPLATE_ALMOST', name: 'jobfair_queue_almost',
    body: 'Queue number {{1}}: there is 1 person ahead of you at {{2}}. Please make your way to the booth now.',
    variables: { 1: '0427', 2: 'Merlion Bank (Booth A03)' },
  },
];

(async () => {
  for (const t of templates) {
    const res = await fetch('https://content.twilio.com/v1/Content', {
      method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ friendly_name: t.name, language: 'en', variables: t.variables, types: { 'twilio/text': { body: t.body } } }),
    });
    const c = await res.json();
    if (!res.ok) { console.error(`Failed to create ${t.name}:`, c); continue; }
    const ap = await fetch(`https://content.twilio.com/v1/Content/${c.sid}/ApprovalRequests/whatsapp`, {
      method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: t.name, category: 'UTILITY' }),
    });
    const a = await ap.json();
    console.log(`${t.env}=${c.sid}    (approval: ${ap.ok ? a.status : JSON.stringify(a)})`);
  }
})();
