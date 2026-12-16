import { spawn } from 'node:child_process';
import { hostname, userInfo } from 'node:os';

function validateHeaderValue(name: string, value: string): void {
  if (!value || /[\r\n]/.test(value)) {
    throw new Error(`${name} must be a non-empty single-line value`);
  }
}

function buildAlertEmail(recipient: string, subject: string, body: string[]): string {
  const sender =
    process.env.ALERT_EMAIL_FROM ||
    `${userInfo().username}@${hostname()}`;

  validateHeaderValue('ALERT_EMAIL_TO', recipient);
  validateHeaderValue('ALERT_EMAIL_FROM', sender);

  return [
    `To: ${recipient}`,
    `From: Movie Night Bot <${sender}>`,
    `Subject: [Movie Night Bot] ${subject}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'This is an automated alert from the Movie Night Bot.',
    '',
    ...body,
    '',
    `Detected at: ${new Date().toISOString()}`,
    '',
  ].join('\n');
}

export function sendDeviceRemovedEmail(recipient: string): Promise<void> {
  return sendEmail(buildAlertEmail(recipient, 'WhatsApp re-pair required', [
    'WhatsApp removed the bot\'s linked-device session, so the bot is offline',
    'and cannot respond to group messages. Re-pair it by scanning a new QR code.',
  ]));
}

export function sendConnectionOfflineEmail(recipient: string, statusCode: number | null): Promise<void> {
  return sendEmail(buildAlertEmail(recipient, 'WhatsApp connection offline', [
    'The bot has been disconnected from WhatsApp for at least 5 minutes.',
    `Last disconnect status: ${statusCode ?? 'unknown'}. Automatic reconnection continues.`,
    'Check the bot logs and Baileys protocol compatibility. Do not delete auth_info based on this alert.',
  ]));
}

export function sendAuthStorageWarningEmail(recipient: string, bytes: number): Promise<void> {
  return sendEmail(buildAlertEmail(recipient, 'WhatsApp auth storage warning', [
    `auth_info uses ${(bytes / 1024 / 1024).toFixed(1)} MiB of disk space (warning threshold: 10 MiB).`,
    'Check disk usage on the bot server. No files have been deleted.',
    'Do not delete session files by age; they contain required encryption state.',
  ]));
}

export function sendPollRecoveryEmail(recipient: string): Promise<void> {
  return sendEmail(buildAlertEmail(recipient, 'Poll delivery needs reconciliation', [
    'A poll send may have reached WhatsApp, but its outcome could not be confirmed.',
    'Suggestions and known message IDs are retained. Automatic retries are blocked.',
    'Inspect the group and persisted attempt before recording an outcome or retrying.',
  ]));
}

function sendEmail(message: string): Promise<void> {
  const sendmailPath = process.env.SENDMAIL_PATH || '/usr/sbin/sendmail';

  return new Promise((resolve, reject) => {
    const sendmail = spawn(sendmailPath, ['-t', '-oi']);
    let stderr = '';
    let settled = false;
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => terminate(new Error('sendmail timed out')), 15000);

    function finish(error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      if (error) reject(error);
      else resolve();
    }

    function terminate(error: Error): void {
      if (settled || failure) return;
      failure = error;
      killTimer = setTimeout(() => {
        sendmail.kill('SIGKILL');
        finish(error);
      }, 1000);
      sendmail.kill('SIGTERM');
      sendmail.stdin.destroy();
    }

    sendmail.stderr.setEncoding('utf8');
    sendmail.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 4096);
    });
    sendmail.on('error', (error) => finish(error));
    sendmail.stdin.on('error', (error) => terminate(error));
    sendmail.on('close', (code) => {
      finish(failure ?? (code === 0 ? undefined : new Error(
        `sendmail exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`
      )));
    });
    sendmail.stdin.end(message);
  });
}
