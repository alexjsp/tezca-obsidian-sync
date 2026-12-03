// Which space keys a device trusts enough to encrypt with (protocol.md "Key commitments").
//
// Wrapped keys come from the host, and a sealed box can be made by anyone who knows a member's
// public key, so the host could otherwise hand out a key it chose. Each key is therefore
// committed to inside the space's own (encrypted, signed) index: `keys`: epoch → JSON
// {fp, by, sig}, where fp fingerprints the key and sig is `by`'s signature over
// (space, epoch, fp). A device encrypts only with keys it trusts:
//   - the user's own vault (root/profile space): committed by the user's own identity;
//   - a shared folder: committed by an owner this device already knew (owners it saw when it
//     first opened the share, its creator, and owners promoted by a known owner, recorded in the
//     index's `owners` map as {by, sig}), or received through an invite (authenticated by the
//     invite's secret);
//   - in a space with no commitments at all (from before they existed): the keys the device
//     holds when it first opens the space, once its index has synced (trust on first use).
// A device opening a space for the first time trusts nothing until its index has synced.
// Untrusted keys are still used to read, never to write.
//
// Past writes by people who have since been removed or demoted still load: a device remembers
// everyone it has seen as a writer, and owners record writers in the index's `writers` map
// (sign pk b64u → {epoch, by, sig}: `by`, an owner, vouches that they could write up to `epoch`),
// so devices that join later know them too.
import { b64u, blake2b256, fromB64u, sigInput, sign, u32, utf8, verify, type Identity } from "./crypto";

export interface Commitment {
	fp: string;
	by: string;
	sig: string;
}

export function keyFingerprint(key: Uint8Array): string {
	return b64u(blake2b256(utf8("tezca-key-fp"), key));
}

function commitMsg(spaceId: string, epoch: number, fp: string): Uint8Array {
	return sigInput("key-commit", spaceId, u32(epoch), fp);
}

function ownerMsg(spaceId: string, owner: string): Uint8Array {
	return sigInput("owner", spaceId, owner);
}

function writerMsg(spaceId: string, writer: string, epoch: number): Uint8Array {
	return sigInput("writer", spaceId, writer, u32(epoch));
}

/** An owner's word that `writer` (b64u sign pk) could write in the space up to `epoch`. */
export interface WriterRecord {
	epoch: number;
	by: string;
	sig: string;
}

export function makeWriterRecord(id: Identity, spaceId: string, writer: string, epoch: number): WriterRecord {
	return { epoch, by: b64u(id.signPk), sig: b64u(sign(id, writerMsg(spaceId, writer, epoch))) };
}

export function writerRecordValid(spaceId: string, writer: string, r: WriterRecord): boolean {
	try {
		return Number.isInteger(r.epoch) && r.epoch >= 0 && verify(fromB64u(r.by), writerMsg(spaceId, writer, r.epoch), fromB64u(r.sig));
	} catch {
		return false;
	}
}

export function makeCommitment(id: Identity, spaceId: string, epoch: number, key: Uint8Array): Commitment {
	const fp = keyFingerprint(key);
	return { fp, by: b64u(id.signPk), sig: b64u(sign(id, commitMsg(spaceId, epoch, fp))) };
}

export function makeOwnerRecord(id: Identity, spaceId: string, owner: string): { by: string; sig: string } {
	return { by: b64u(id.signPk), sig: b64u(sign(id, ownerMsg(spaceId, owner))) };
}

/** Does commitment `c` vouch for `key` at `epoch`, signed by `c.by`? (Who may sign is the caller's call.) */
export function commitmentValid(c: Commitment, spaceId: string, epoch: number, key: Uint8Array): boolean {
	try {
		return c.fp === keyFingerprint(key) && verify(fromB64u(c.by), commitMsg(spaceId, epoch, c.fp), fromB64u(c.sig));
	} catch {
		return false;
	}
}

export function ownerRecordValid(spaceId: string, owner: string, r: { by: string; sig: string }): boolean {
	try {
		return verify(fromB64u(r.by), ownerMsg(spaceId, owner), fromB64u(r.sig));
	} catch {
		return false;
	}
}

/** What a device remembers about a space's keys (persisted per space). */
export interface TrustState {
	/** Epochs whose keys this device trusts. */
	epochs: number[];
	/** Owners (sign pk, b64u) this device trusts to commit new keys (shared folders). */
	owners: string[];
	/** Uncommitted keys up to this epoch are trusted (spaces from before commitments only). */
	ceiling?: number;
	/** Still deciding: the index hasn't synced with the server since this device first opened the space. */
	bootstrapping?: boolean;
	/** Newest epoch ever trusted: the device never encrypts with an older one. */
	highest?: number;
	/** Where each doc stood when newer epochs became trusted (writes under older epochs after that are refused). */
	cuts?: EpochCut[];
	/** A newer epoch became trusted and its cut isn't recorded yet. */
	pendingCut?: number;
	/**
	 * Everyone this device has seen as a writer (owner or editor), with the newest epoch they
	 * were one at: their past writes still load after they're removed or demoted.
	 */
	writers?: Record<string, number>;
}

/**
 * When `epoch` became trusted on this device, each doc's server head (seq as a decimal string;
 * a doc that's missing had none). Updates and snapshots under an older epoch with a higher seq
 * were written after the change of key and are refused.
 */
export interface EpochCut {
	epoch: number;
	heads: Record<string, string>;
}
