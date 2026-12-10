// What a person is told when a setup step fails.
import { describe, expect, it } from "vitest";
import { HttpError, friendlyError } from "../src/core/setup";

describe("friendlyError", () => {
	it("tells people to ask for a new invite when the host refuses one", () => {
		for (const msg of ["invite not found", "invite expired", "invite expired or revoked", "invite already redeemed"])
			expect(friendlyError(new HttpError(410, msg))).toBe("This invite link was already used or has expired. Ask the person who sent it for a new one.");
	});

	it("explains pairing links when one is gone", () => {
		expect(friendlyError(new HttpError(404, "pairing not found"))).toBe(
			"Pairing links work once and expire after 15 minutes. Create a new one on your other device.",
		);
	});

	it("points at the clock when the host refuses the request's time", () => {
		expect(friendlyError(new HttpError(401, "timestamp outside allowed skew"))).toBe("This device's clock is wrong. Set it to update automatically and try again.");
	});

	it("names the host it couldn't reach", () => {
		const e = new Error("timed out connecting to host");
		expect(friendlyError(e, "https://notes.example.com:8443/")).toBe("Couldn't reach notes.example.com:8443. Check the address and that the server is running.");
		expect(friendlyError(e, "notes.example.com")).toBe("Couldn't reach notes.example.com. Check the address and that the server is running.");
		expect(friendlyError(e)).toBe("Couldn't reach the server. Check the address and that the server is running.");
	});

	it("keeps any other message as it is", () => {
		expect(friendlyError(new HttpError(403, "not an owner of this share"))).toBe("not an owner of this share");
		expect(friendlyError("something odd")).toBe("something odd");
	});
});
