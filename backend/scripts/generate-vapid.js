'use strict';
/**
 * Generate VAPID keys for Web Push. Run ONCE, locally:
 *   node backend/scripts/generate-vapid.js
 * Then paste the three values ONLY into Render → Environment
 * (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT).
 * NEVER commit them, never paste the private key in chat.
 * Rotating keys invalidates every existing subscription (users re-enable).
 */
const { generateVapidKeys } = require('../src/push');

const { publicKey, privateKey } = generateVapidKeys();
console.log('Add these to Render → Environment (values shown once, store nowhere else):');
console.log('VAPID_PUBLIC_KEY=' + publicKey);
console.log('VAPID_PRIVATE_KEY=' + privateKey);
console.log('VAPID_SUBJECT=mailto:you@example.com   <- replace with your contact email');
