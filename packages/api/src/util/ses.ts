import { SESClient, SendEmailCommand } from "@aws-sdk/client-ses";

const client = new SESClient({ region: "us-east-1" });

interface ContactSubmission {
  name: string;
  email: string;
  message: string;
}

/**
 * Sends a contact-form submission to the team via AWS SES.
 * The submitter's email is set as Reply-To so the team can reply directly.
 */
export async function sendContactEmail({ name, email, message }: ContactSubmission): Promise<void> {
  // Read at call-time: this module is imported before initializeSecrets() runs,
  // so values cached at module load could miss async-populated env vars.
  const fromEmail = process.env.CONTACT_FROM_EMAIL;
  const toEmail = process.env.CONTACT_TO_EMAIL || "partnerships@kairosswap.com";
  if (!fromEmail) {
    throw new Error("CONTACT_FROM_EMAIL is not configured");
  }

  const body = `New contact form submission from kairosswap.com\n\nName: ${name}\nEmail: ${email}\n\nMessage:\n${message}`;

  const command = new SendEmailCommand({
    Source: fromEmail,
    Destination: { ToAddresses: [toEmail] },
    ReplyToAddresses: [email],
    Message: {
      Subject: { Data: `New Kairos contact form submission from ${name}`, Charset: "UTF-8" },
      Body: { Text: { Data: body, Charset: "UTF-8" } },
    },
  });

  await client.send(command);
}
