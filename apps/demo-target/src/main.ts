import { startDemoTarget } from "./server.ts";

const port = Number(process.env.PORT ?? 4010);
const demo = await startDemoTarget({
  port,
  testSupportApi: process.env.DEMO_TEST_SUPPORT === "1",
  // The "email outbox" for manual runs: enter this code in the browser pane while you are in control.
  onOtpIssued: (email, code) => console.log(`[outbox] verification code for ${email}: ${code}`),
});
console.log(`demo target listening on ${demo.url}  (login: qa.user@example.test / Correct-Horse-9)`);
