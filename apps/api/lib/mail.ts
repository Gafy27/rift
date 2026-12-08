import nodemailer, { type Transporter } from 'nodemailer';
import { LOGIN_CODE_TTL_MINUTES } from '@rift/shared';
import { env } from './env';

// Sends mail over SMTP. Configured by SMTP_* and MAIL_FROM; nothing here is logged.

let transport: Transporter | undefined;

function mailer(): Transporter {
  if (!transport) {
    const e = env();
    transport = nodemailer.createTransport({
      host: e.SMTP_HOST,
      port: e.SMTP_PORT,
      // 465 is implicit TLS; other ports upgrade with STARTTLS.
      secure: e.SMTP_PORT === 465,
      auth: { user: e.SMTP_USER, pass: e.SMTP_PASS },
    });
  }
  return transport;
}

/** The code finishes a sign-in that the CLI started. It works once. */
export async function sendSignInCode(to: string, code: string): Promise<void> {
  await mailer().sendMail({
    from: env().MAIL_FROM,
    to,
    subject: 'Sign in to Rift',
    text: [
      'Your sign-in code for Rift:',
      '',
      `    ${code}`,
      '',
      `It expires in ${LOGIN_CODE_TTL_MINUTES} minutes and works once.`,
      'Type it into the sign-in page in your browser.',
      'If you did not start a sign-in, ignore this email.',
    ].join('\n'),
  });
}
