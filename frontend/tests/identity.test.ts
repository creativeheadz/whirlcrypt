import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSenderIdentity,
  fingerprint,
  signAttestation,
  verifyAttestation,
} from '../src/crypto/identity';

describe('Sender attestation payload binding (v2.1 + v2 fallback)', () => {
  it('binds Ed25519 signature to fileId, salt, and keyOrWrapped', async () => {
    const id = await createSenderIdentity();
    const fileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = crypto.getRandomValues(new Uint8Array(16));

    const sig = await signAttestation(id, fileId, { salt, keyOrWrapped: key });

    // Valid match
    assert.equal(await verifyAttestation(fileId, id.pubkey, sig, { salt, keyOrWrapped: key }), true);

    // Swapped key fails
    const otherKey = crypto.getRandomValues(new Uint8Array(16));
    assert.equal(await verifyAttestation(fileId, id.pubkey, sig, { salt, keyOrWrapped: otherKey }), false);

    // Swapped salt fails
    const otherSalt = crypto.getRandomValues(new Uint8Array(16));
    assert.equal(await verifyAttestation(fileId, id.pubkey, sig, { salt: otherSalt, keyOrWrapped: key }), false);

    // Swapped fileId fails
    assert.equal(
      await verifyAttestation('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', id.pubkey, sig, { salt, keyOrWrapped: key }),
      false
    );
  });

  it('remains backward-compatible with legacy v2 (fileId-only) signatures', async () => {
    const id = await createSenderIdentity();
    const fileId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = crypto.getRandomValues(new Uint8Array(16));

    // Sign without binding (legacy v2 format)
    const legacySig = await signAttestation(id, fileId);
    assert.equal(
      await verifyAttestation(fileId, id.pubkey, legacySig, { salt, keyOrWrapped: key }),
      true
    );
  });

  it('formats 64-bit SHA-256 fingerprint as four 4-hex-char groups', async () => {
    const id = await createSenderIdentity();
    const fp = await fingerprint(id.pubkey);
    assert.match(fp, /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
  });
});
