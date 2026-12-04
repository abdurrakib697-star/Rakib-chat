const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");

let testEnv;
const PROJECT_ID = process.env.GCP_PROJECT || "demo-no-project";
const ALICE_UID = "alice_123";
const BOB_UID = "bob_456";
const CHARLIE_UID = "charlie_789";
const ADMIN_EMAIL = "abdurrakib697@gmail.com";

const [emulatorHost, emulatorPortStr] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8085").split(":");
const emulatorPort = parseInt(emulatorPortStr, 10);

before(async () => {
  const rules = fs.readFileSync("./firestore.rules", "utf8");
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: emulatorHost,
      port: emulatorPort,
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

function nowTs() {
  return new Date(Date.now() - 2000);
}

test("Unauthenticated user: denied across all collections", async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(unauthDb.collection("users").doc(ALICE_UID).get());
  await assertFails(unauthDb.collection("conversations").get());
  await assertFails(unauthDb.collection("statuses").get());
  await assertFails(unauthDb.collection("reports").get());
  await assertFails(
    unauthDb.collection("usernames").doc("alice_bd").set({
      userId: ALICE_UID,
      createdAt: nowTs(),
    })
  );
});

test("User profile, username claim, and PII isolation", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const ts = nowTs();

  await assertSucceeds(
    aliceDb.collection("usernames").doc("alice_bd").set({
      userId: ALICE_UID,
      createdAt: ts,
    })
  );

  // Duplicate username claim fails
  await assertFails(
    bobDb.collection("usernames").doc("alice_bd").set({
      userId: BOB_UID,
      createdAt: ts,
    })
  );

  // Public profile creation without suspended=true or ghost field
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      username: "alice_bd",
      fullName: "Alice Rahman",
      about: "Hello",
      allowPhoneSearch: true,
      online: true,
      suspended: true, // forbidden self-suspend
      createdAt: ts,
      updatedAt: ts,
    })
  );

  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).set({
      userId: ALICE_UID,
      username: "alice_bd",
      fullName: "Alice Rahman",
      about: "Available on Rakib Chat",
      allowPhoneSearch: true,
      phoneHash: "abc123hash",
      online: true,
      suspended: false,
      lastSeen: ts,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Private PII doc
  await assertSucceeds(
    aliceDb.collection("users").doc(ALICE_UID).collection("private").doc("info").set({
      userId: ALICE_UID,
      phoneNumber: "+8801711111111",
      email: "alice@example.com",
      showOnlineStatus: true,
      showReadReceipts: true,
      statusPrivacy: "FRIENDS",
      notificationSound: true,
      language: "bn",
      darkMode: "SYSTEM",
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Bob can get Alice's public profile, CANNOT read Alice's private PII, CANNOT list all users
  await assertSucceeds(bobDb.collection("users").doc(ALICE_UID).get());
  await assertFails(bobDb.collection("users").doc(ALICE_UID).collection("private").doc("info").get());
  await assertFails(bobDb.collection("users").get());

  // Alice cannot self-modify suspended or add ghost fields
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      suspended: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(
    aliceDb.collection("users").doc(ALICE_UID).update({
      isVerified: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );
});

test("Friend requests, friendships, and blocking", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlieDb = testEnv.authenticatedContext(CHARLIE_UID).firestore();
  const ts = nowTs();

  await assertSucceeds(
    aliceDb.collection("friendRequests").doc("req_1").set({
      senderId: ALICE_UID,
      receiverId: BOB_UID,
      senderName: "Alice",
      senderUsername: "alice_bd",
      receiverName: "Bob",
      receiverUsername: "bob_bd",
      status: "PENDING",
      participantIds: [ALICE_UID, BOB_UID],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Sender cannot accept own request; Charlie cannot read it
  await assertFails(
    aliceDb.collection("friendRequests").doc("req_1").update({
      status: "ACCEPTED",
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertFails(charlieDb.collection("friendRequests").doc("req_1").get());

  // Receiver Bob can accept
  await assertSucceeds(
    bobDb.collection("friendRequests").doc("req_1").update({
      status: "ACCEPTED",
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Friendship creation and scoped query
  await assertSucceeds(
    bobDb.collection("friendships").doc("alice_123_bob_456").set({
      participantIds: [ALICE_UID, BOB_UID],
      requesterId: ALICE_UID,
      receiverId: BOB_UID,
      status: "ACTIVE",
      createdAt: ts,
      updatedAt: ts,
    })
  );
  await assertSucceeds(
    aliceDb.collection("friendships").where("participantIds", "array-contains", ALICE_UID).get()
  );
  await assertFails(charlieDb.collection("friendships").get());
});

test("Conversations, group management, and messages", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlieDb = testEnv.authenticatedContext(CHARLIE_UID).firestore();
  const ts = nowTs();

  await assertSucceeds(
    aliceDb.collection("conversations").doc("conv_group_1").set({
      type: "GROUP",
      title: "Dhaka Devs",
      creatorId: ALICE_UID,
      adminUids: [ALICE_UID],
      memberUids: [ALICE_UID, BOB_UID],
      lastMessageText: "Group created",
      lastMessageSenderId: ALICE_UID,
      lastMessageType: "SYSTEM",
      lastMessageAt: ts,
      unreadCounts: { [ALICE_UID]: 0, [BOB_UID]: 1 },
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Scoped query succeeds; unfiltered or non-member fails
  await assertSucceeds(
    bobDb.collection("conversations").where("memberUids", "array-contains", BOB_UID).get()
  );
  await assertFails(charlieDb.collection("conversations").doc("conv_group_1").get());

  // Message creation & read
  await assertSucceeds(
    aliceDb.collection("conversations").doc("conv_group_1").collection("messages").doc("msg_1").set({
      conversationId: "conv_group_1",
      senderId: ALICE_UID,
      senderName: "Alice",
      type: "TEXT",
      text: "Assalamu Alaikum!",
      readBy: [ALICE_UID],
      deliveredTo: [ALICE_UID],
      deletedForAll: false,
      memberUids: [ALICE_UID, BOB_UID],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Scoped message list succeeds for Bob, fails for Charlie
  await assertSucceeds(
    bobDb
      .collection("conversations")
      .doc("conv_group_1")
      .collection("messages")
      .where("memberUids", "array-contains", BOB_UID)
      .get()
  );
  await assertFails(
    charlieDb
      .collection("conversations")
      .doc("conv_group_1")
      .collection("messages")
      .doc("msg_1")
      .get()
  );
  await assertFails(
    charlieDb
      .collection("conversations")
      .doc("conv_group_1")
      .collection("messages")
      .get()
  );
  // Charlie cannot spoof memberUids on create because parent conversation is checked
  await assertFails(
    charlieDb.collection("conversations").doc("conv_group_1").collection("messages").doc("msg_spoof").set({
      conversationId: "conv_group_1",
      senderId: CHARLIE_UID,
      senderName: "Charlie",
      type: "TEXT",
      text: "Intruder",
      readBy: [CHARLIE_UID],
      deliveredTo: [CHARLIE_UID],
      deletedForAll: false,
      memberUids: [ALICE_UID, BOB_UID, CHARLIE_UID],
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Bob marks read; Alice deletes for everyone
  await assertSucceeds(
    bobDb.collection("conversations").doc("conv_group_1").collection("messages").doc("msg_1").update({
      readBy: [ALICE_UID, BOB_UID],
      deliveredTo: [ALICE_UID, BOB_UID],
      updatedAt: new Date(Date.now() - 500),
    })
  );
  await assertSucceeds(
    aliceDb.collection("conversations").doc("conv_group_1").collection("messages").doc("msg_1").update({
      deletedForAll: true,
      text: "",
      updatedAt: new Date(Date.now() - 400),
    })
  );
});

test("Statuses, WebRTC calls, and terminal state locking", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const charlieDb = testEnv.authenticatedContext(CHARLIE_UID).firestore();
  const ts = nowTs();
  const expiresAt = new Date(Date.now() + 24 * 3600 * 1000);

  await assertSucceeds(
    aliceDb.collection("statuses").doc("st_1").set({
      userId: ALICE_UID,
      authorName: "Alice",
      authorUsername: "alice_bd",
      type: "TEXT",
      text: "Eid Mubarak!",
      backgroundColorHex: "#0C5E52",
      privacy: "FRIENDS",
      allowedViewerUids: [ALICE_UID, BOB_UID],
      viewerUids: [],
      expiresAt,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  await assertSucceeds(
    bobDb.collection("statuses").where("allowedViewerUids", "array-contains", BOB_UID).get()
  );
  await assertFails(charlieDb.collection("statuses").doc("st_1").get());

  // Call signaling + terminal state lock
  await assertSucceeds(
    aliceDb.collection("calls").doc("call_1").set({
      callerId: ALICE_UID,
      callerName: "Alice",
      calleeId: BOB_UID,
      calleeName: "Bob",
      participantIds: [ALICE_UID, BOB_UID],
      callType: "VIDEO",
      status: "RINGING",
      offerSdp: "v=0...",
      durationSec: 0,
      createdAt: ts,
      updatedAt: ts,
    })
  );

  await assertSucceeds(
    bobDb.collection("calls").doc("call_1").update({
      status: "ENDED",
      durationSec: 12,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Terminal state lock: once ENDED, cannot reopen
  await assertFails(
    aliceDb.collection("calls").doc("call_1").update({
      status: "CONNECTED",
      updatedAt: new Date(Date.now() - 200),
    })
  );
});

test("Reports and Admin moderation with email spoofing guard", async () => {
  const aliceDb = testEnv.authenticatedContext(ALICE_UID).firestore();
  const bobDb = testEnv.authenticatedContext(BOB_UID).firestore();
  const spoofedAdminDb = testEnv
    .authenticatedContext("spoof_uid", { email: ADMIN_EMAIL, email_verified: false })
    .firestore();
  const realAdminDb = testEnv
    .authenticatedContext("real_admin_uid", { email: ADMIN_EMAIL, email_verified: true })
    .firestore();
  const ts = nowTs();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await ctx.firestore().collection("users").doc(BOB_UID).set({
      userId: BOB_UID,
      username: "bob_bd",
      fullName: "Bob",
      about: "Hi",
      allowPhoneSearch: false,
      online: false,
      suspended: false,
      createdAt: ts,
      updatedAt: ts,
    });
  });

  await assertSucceeds(
    aliceDb.collection("reports").doc("rep_1").set({
      reporterId: ALICE_UID,
      reportedUserId: BOB_UID,
      category: "SPAM",
      reason: "Sending spam links",
      status: "OPEN",
      createdAt: ts,
      updatedAt: ts,
    })
  );

  // Non-admin & unverified admin cannot read or update reports or suspend Bob
  await assertFails(bobDb.collection("reports").doc("rep_1").get());
  await assertFails(spoofedAdminDb.collection("reports").doc("rep_1").get());
  await assertFails(
    spoofedAdminDb.collection("users").doc(BOB_UID).update({
      suspended: true,
      updatedAt: new Date(Date.now() - 500),
    })
  );

  // Verified admin succeeds
  await assertSucceeds(realAdminDb.collection("reports").get());
  await assertSucceeds(
    realAdminDb.collection("reports").doc("rep_1").update({
      status: "ACTION_TAKEN",
      adminNote: "Suspended user",
      updatedAt: new Date(Date.now() - 400),
    })
  );
  await assertSucceeds(
    realAdminDb.collection("users").doc(BOB_UID).update({
      suspended: true,
      updatedAt: new Date(Date.now() - 300),
    })
  );
});
