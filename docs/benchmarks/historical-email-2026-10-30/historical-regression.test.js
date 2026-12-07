import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const query = jest.fn();
const send = jest.fn();
const originalApiKey = process.env.RESEND_API_KEY;

jest.unstable_mockModule('../../src/config/database.js', () => ({ db: { query } }));
jest.unstable_mockModule('resend', () => ({
  Resend: class {
    constructor() { this.emails = { send }; }
  },
}));

let sendEmail;

beforeAll(async () => {
  process.env.RESEND_API_KEY = 'test-key';
  ({ sendEmail } = await import('../../src/services/email/index.js'));
});

afterAll(() => {
  if (originalApiKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = originalApiKey;
});

beforeEach(() => {
  query.mockReset();
  send.mockReset();
  send.mockResolvedValue({ data: { id: 'test-message' }, error: null });
});

const reminder = {
  to: 'artisan@example.test',
  template: 'service-request-radar-review',
  data: { reference: '#1003', url: 'https://services.nicehub.app/intervention/3' },
};

describe('email notification preference', () => {
  test('does not send a Radar reminder when emails are muted', async () => {
    query.mockResolvedValue({ rows: [{ email: reminder.to, emails_muted: true }] });

    await expect(sendEmail(reminder)).resolves.toMatchObject({
      success: true, skipped: true, reason: 'emails_muted',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('does not send when the preference cannot be checked', async () => {
    query.mockRejectedValue(new Error('database temporarily unavailable'));

    await expect(sendEmail(reminder)).resolves.toMatchObject({
      success: false, error: 'Email preference unavailable',
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('sends the reminder when emails are enabled', async () => {
    query.mockResolvedValue({ rows: [{ email: reminder.to, emails_muted: false }] });

    await expect(sendEmail(reminder)).resolves.toMatchObject({ success: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
