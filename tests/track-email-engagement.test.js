const assert = require("node:assert/strict");
const test = require("node:test");
const {
  createTrackEmailOpen,
  createTrackProposalClick,
  createTrackVendorResponseClick,
} = require("../src/modules/email/application/trackEmailEngagement");

test("email open forwards tracking id and deterministic timestamp", async () => {
  let repositoryInput;
  const occurredAt = new Date("2026-07-16T12:00:00.000Z");
  const track = createTrackEmailOpen({
    now: () => occurredAt,
    repository: {
      markOpenedOnce: async (input) => {
        repositoryInput = input;
      },
    },
  });

  await track("tracking-001");

  assert.deepEqual(repositoryInput, { trackingId: "tracking-001", occurredAt });
});

test("tracked proposal click uses campaign slug and ignores supplied redirect", async () => {
  let repositoryInput;
  const track = createTrackProposalClick({
    frontendBaseUrl: "https://app.example.com/",
    repository: {
      markProposalClickedOnce: async (input) => {
        repositoryInput = input;
        return { proposalSlug: "annual-summit-123" };
      },
    },
  });

  const redirect = await track({
    trackingId: "tracking-001",
    fallbackRedirect: "https://attacker.example/redirect",
  });

  assert.equal(repositoryInput.trackingId, "tracking-001");
  assert.equal(
    redirect,
    "https://app.example.com/proposal-view/annual-summit-123?source=email",
  );
});

test("unmatched click only follows a fallback URL on the app's own origin", async () => {
  for (const [create, method] of [
    [createTrackProposalClick, "markProposalClickedOnce"],
    [createTrackVendorResponseClick, "markVendorResponseClickedOnce"],
  ]) {
    const track = create({
      frontendBaseUrl: "https://app.example.com/",
      repository: { [method]: async () => null },
    });
    const home = "https://app.example.com";
    assert.equal(await track({ trackingId: "missing", fallbackRedirect: "javascript:alert(1)" }), home);
    assert.equal(await track({ trackingId: "missing", fallbackRedirect: "https://evil.example/x" }), home);
    assert.equal(await track({ trackingId: "missing", fallbackRedirect: "https://app.example.com.evil.example/x" }), home);
    assert.equal(await track({ trackingId: "missing", fallbackRedirect: "http://app.example.com/x" }), home);
    assert.equal(await track({ trackingId: "missing", fallbackRedirect: "https://user@evil.example/x" }), home);
    assert.equal(await track({ trackingId: "missing" }), home);
    assert.equal(
      await track({ trackingId: "missing", fallbackRedirect: "https://app.example.com/proposal-view/x?source=email" }),
      "https://app.example.com/proposal-view/x?source=email",
    );
  }
});

test("vendor-response click omits recipient PII and preserves tracking context", async () => {
  const track = createTrackVendorResponseClick({
    frontendBaseUrl: "https://app.example.com",
    repository: {
      markVendorResponseClickedOnce: async () => ({
        proposalSlug: "annual-summit-123",
        recipientEmail: "vendor+sales@example.com",
      }),
    },
  });

  const redirect = await track({ trackingId: "tracking id/001" });

  assert.equal(
    redirect,
    "https://app.example.com/vendor-response/annual-summit-123?source=email&tid=tracking%20id%2F001",
  );
});

test("tracked redirects preserve only the opaque access grant from the supplied URL", async () => {
  const click = createTrackProposalClick({
    repository: { markProposalClickedOnce: async () => ({ proposalSlug: "safe-proposal" }) },
    frontendBaseUrl: "https://app.example.com",
  });
  assert.equal(
    await click({ trackingId: "t", fallbackRedirect: "https://evil.example/x?accessGrant=opaque-token&admin=true" }),
    "https://app.example.com/proposal-view/safe-proposal?source=email&accessGrant=opaque-token",
  );
});
