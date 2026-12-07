import { jest, test, expect } from '@jest/globals';

const update = jest.fn(async () => {});
const entryDoc = jest.fn(() => ({ update }));
const entries = jest.fn(() => ({ doc: entryDoc }));
const userDoc = jest.fn(() => ({ collection: entries }));
const userInboxes = jest.fn(() => ({ doc: userDoc }));
const firestore = jest.fn(() => ({ collection: userInboxes }));

jest.unstable_mockModule('../../src/services/push.js', () => ({
  getFirebaseAdmin: async () => ({ firestore }),
}));

const { resetServiceRequestInboxUnread } = await import('../../src/services/serviceRequestNotifications.js');

test('reading a candidate thread clears the same inbox entry for both participants', async () => {
  for (const readerId of ['creator-id', 'candidate-id']) {
    entryDoc.mockClear();
    userDoc.mockClear();
    update.mockClear();

    await resetServiceRequestInboxUnread(readerId, 10, 'candidate-id');

    expect(userDoc).toHaveBeenCalledWith(readerId);
    expect(entryDoc).toHaveBeenCalledWith('SR-10_candidate-id');
    expect(update).toHaveBeenCalledWith({ unread_count: 0 });
  }
});
