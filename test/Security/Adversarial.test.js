// test/Security/Adversarial.test.js
//
// Adversarial tests for the Monerium escrow in TokenFactory.
//   A. Stateful fuzzing: random buys, donations, burns, rejections, resubmissions, re-mints,
//      cancellations and refunds over several projects; the accounting invariant is checked
//      after every step and every project must end exactly settled.
//   B. Cross-project isolation: nobody can reach another project's EURe.
//   C. Refund economics: splitting, many holders, rounding, secondary market.
//   D. Time boundaries, to the second.
//   E. Access control and pause.
//   F. Residual risks: tests that DOCUMENT behaviour that depends on trust or on Monerium
//      (they pass when the risk exists; they're there so a change in behaviour is noticed).

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deploySystem, kycApprove, closeRaise, ONE_DAY } = require("../Suite/helpers");

const IBAN  = "PT50000201231234567890154";
const IBAN2 = "DE89370400440532013000";
const E     = (n) => ethers.parseEther(String(n));
const PRICE = E("100.004");
const THRESHOLD = E(500);
const paidFor = (n) => { const c = PRICE * BigInt(n); return c + c * 300n / 10_000n; };

// Deterministic PRNG so a failing seed can be replayed
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("TokenFactory — adversarial (Monerium escrow)", function () {
  let ctx, tf, eure, signers, OFFSET, WINDOW, TIMEOUT;

  async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
  async function increaseTime(s) {
    await ethers.provider.send("evm_increaseTime", [s]);
    await ethers.provider.send("evm_mine", []);
  }
  async function setTime(ts) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
  }

  async function createProject({ iban = IBAN, token = eure } = {}) {
    await tf.connect(ctx.propOwner).createProperty(
      1000, 1000, 1000, PRICE, THRESHOLD, token.target, token.target, "P", "P");
    const id = Number(await tf.propertyCounter()) - 1;
    if (iban) await tf.connect(ctx.owner).setOwnerIban(id, iban);
    await tf.connect(ctx.fundsManager).approveProperty(id, (await now()) + 30 * ONE_DAY, 1000);
    return id;
  }

  async function fund(who, token = eure) {
    await kycApprove(ctx, who);
    await token.mint(who.address, E(10_000_000));
    await token.connect(who).approve(tf.target, ethers.MaxUint256);
  }

  async function buy(who, id, n) {
    await tf.connect(who).buyTokens(who.address, id, n);
  }

  async function complete(id) {
    await closeRaise(ctx, id);
    await tf.connect(ctx.random).completeRaise(id);
  }

  async function assetOf(id) {
    return ethers.getContractAt("PropertyToken", (await tf.property(id)).asset);
  }

  // Refund `who` for project `id`, either from undelivered rights or by returning tokens
  async function refund(who, id, viaTokens) {
    if (viaTokens) {
      const r = await tf.rightForTokens(who.address, id);
      if (r > 0n) await tf.getInvestmentTokens(who.address, id);
      const pt = await assetOf(id);
      const bal = await pt.balanceOf(who.address);
      await pt.connect(who).approve(tf.target, bal);
      return tf.connect(who).claimRefund(id, bal / 10n ** 18n);
    }
    return tf.connect(who).claimRefund(id, 0);
  }

  beforeEach(async function () {
    ctx = await deploySystem();
    tf = ctx.tokenFactory;
    signers = await ethers.getSigners();
    OFFSET  = Number(await tf.ORDER_TIME_OFFSET());
    WINDOW  = Number(await tf.RESUBMIT_WINDOW());
    TIMEOUT = Number(await tf.PAYOUT_TIMEOUT());
    eure = await (await ethers.getContractFactory("MockEURe")).deploy();
    await tf.connect(ctx.owner).addWhitelistedToken(eure.target);
    await tf.connect(ctx.owner).setMoneriumToken(eure.target, true);
    await kycApprove(ctx, ctx.propOwner);
    await kycApprove(ctx, { address: tf.target }); // needed to take tokens back on refunds
  });

  // ─── A. Stateful fuzzing ──────────────────────────────────────────────────

  describe("A. stateful fuzzing", function () {
    // FUZZ_RUNS=200 npx hardhat test test/Security/Adversarial.test.js  for a deeper run
    const runs  = Number(process.env.FUZZ_RUNS || 0);
    const seeds = runs ? Array.from({ length: runs }, (_, k) => 1000 + k) : [1, 7, 42, 1337, 9001, 31337];
    const seen  = {};
    after(function () { if (process.env.FUZZ_STATS) console.log("      paths exercised:", seen); });
    for (const seed of seeds) {
      it(`seed ${seed}: invariant holds after every step and every project ends exactly settled`, async function () {
        this.timeout(300_000);
        const rnd = mulberry32(seed);
        const pick = (n) => Math.floor(rnd() * n);
        const investors = signers.slice(10, 16);
        for (const inv of investors) await fund(inv);
        const attacker = signers[16];
        await eure.mint(attacker.address, E(1_000_000));

        // Model
        let donated = 0n;           // EURe sent straight to the escrow
        let outstandingBurn = 0n;   // burned by "Monerium" but not yet confirmed or minted back
        const burnedFor = {};       // id -> amount burned and not settled
        const bought = {};          // id -> { investorIndex: tokens }
        const outcome = {};         // id -> "processed" | "cancelled" | "recovered"

        const check = async (label) => {
          const k = label.replace(/ \d+.*$/, ""); seen[k] = (seen[k] || 0) + 1;
          const bal  = await eure.balanceOf(tf.target);
          const held = await tf.totalHeld(eure.target);
          expect(bal, `invariant after ${label}`).to.equal(held + donated - outstandingBurn);
        };
        const donate = async () => {
          const amt = BigInt(1 + pick(1000)) * (rnd() < 0.5 ? 1n : 10n ** 15n);
          await eure.connect(attacker).transfer(tf.target, amt);
          donated += amt;
        };

        // 4 projects; project 3 stays below the threshold
        const ids = [];
        for (let k = 0; k < 4; k++) ids.push(await createProject());
        for (const id of ids) {
          bought[id] = {};
          const isLow = id === ids[3];
          const buyers = isLow ? 1 : 2 + pick(4);
          for (let b = 0; b < buyers; b++) {
            const i = pick(investors.length);
            const n = isLow ? 2 : 1 + pick(8);
            await buy(investors[i], id, n);
            bought[id][i] = (bought[id][i] || 0) + n;
            if (rnd() < 0.3) await donate();
            await check(`buy ${id}`);
          }
        }
        // Make sure every project except the low one reaches the threshold
        for (const id of ids.slice(0, 3)) {
          const tokens = Object.values(bought[id]).reduce((a, b) => a + b, 0);
          if (tokens < 5) { await buy(investors[0], id, 5); bought[id][0] = (bought[id][0] || 0) + 5; }
        }

        const treasury0 = await eure.balanceOf(ctx.treasury.address);
        const dev0      = await eure.balanceOf(ctx.propOwner.address);
        let expFees = 0n, expDust = 0n;

        // Close and complete in random order; the low one is refunded
        await closeRaise(ctx, ids[3]);
        for (const id of [...ids.slice(0, 3)].sort(() => rnd() - 0.5)) {
          await tf.connect(ctx.random).completeRaise(id);
          await check(`complete ${id}`);
        }
        for (const i of Object.keys(bought[ids[3]])) {
          await tf.recoverFundsInvested(investors[i].address, ids[3]);
          outcome[ids[3]] = "recovered";
        }
        await check("recover");

        // Drive payouts with random Monerium behaviour
        for (let step = 0; step < 80; step++) {
          if (rnd() < 0.2) { await donate(); await check("donation"); }
          const live = Number(await tf.liveOrderOf(eure.target));
          if (live === 0) {
            if ((await tf.payoutQueueLength(eure.target)) === 0n) break;
            await tf.connect(ctx.random).issueNextPayoutOrder(eure.target);
            await check("issueNext");
            continue;
          }
          const id = live - 1;
          const o = await tf.payoutOrders(id);

          if (o.rejectedAt === 0n) {
            const r = rnd();
            if (r < 0.45) {                           // Monerium executes
              expFees += (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
              expDust += (await tf.propertyOwnerShare(id)) - o.amount;
              await eure.moneriumBurn(tf.target, o.amount);
              if (rnd() < 0.5) await donate();          // try to hide the burn
              await tf.connect(ctx.fundsManager).confirmPayoutProcessed(id);
              outcome[id] = "processed";
              await check(`processed ${id}`);
            } else if (r < 0.75) {                    // rejected before burn
              await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
              await check(`rejected ${id}`);
            } else {                                  // burned, then rejected (re-mint later)
              await eure.moneriumBurn(tf.target, o.amount);
              outstandingBurn += o.amount; burnedFor[id] = o.amount;
              await check(`burn ${id}`);
              await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
              await check(`rejected after burn ${id}`);
            }
          } else if (burnedFor[id]) {
            // Nothing can move the project while its EURe is out
            await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.reverted;
            await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.reverted;
            await expect(tf.connect(ctx.propOwner).claimPayoutOnChain(id)).to.be.reverted;
            await eure.mint(tf.target, burnedFor[id]);   // Monerium mints it back
            outstandingBurn -= burnedFor[id]; delete burnedFor[id];
            await check(`re-mint ${id}`);
          } else if (!o.resubmitted && rnd() < 0.5) {
            await tf.connect(ctx.owner).resubmitPayout(id);
            await check(`resubmit ${id}`);
          } else if (rnd() < 0.4) {                     // developer withdraws on-chain
            expFees += (await tf.platformFee(id)) + (await tf.ownersPlatformFee(id));
            expDust += await tf.propertyOwnerShare(id);   // whole share to the developer
            if (rnd() < 0.5) await donate();
            await tf.connect(ctx.propOwner).claimPayoutOnChain(id);
            outcome[id] = "claimed";
            await check(`claimOnChain ${id}`);
          } else {
            await increaseTime(WINDOW + 60);
            await tf.connect(ctx.owner).cancelFailedPayout(id);
            outcome[id] = "cancelled";
            await check(`cancel ${id}`);
            for (const [i, n] of Object.entries(bought[id])) {
              const inv = investors[i];
              const before = await eure.balanceOf(inv.address);
              await refund(inv, id, rnd() < 0.5);
              expect(await eure.balanceOf(inv.address) - before, `refund ${id}/${i}`).to.equal(paidFor(n));
              await check(`refund ${id}`);
            }
            expect(await tf.refundPool(id)).to.equal(0);
            expect(await tf.refundTokens(id)).to.equal(0);
          }
        }

        // Every project reached a final outcome
        for (const id of ids) expect(outcome[id], `project ${id}`).to.not.equal(undefined);
        // Nothing owed is left; only donations remain
        expect(await tf.totalHeld(eure.target)).to.equal(0);
        expect(await eure.balanceOf(tf.target)).to.equal(donated);
        // Treasury got exactly the fees of processed/claimed projects, developer exactly their dust/share
        expect(await eure.balanceOf(ctx.treasury.address) - treasury0).to.equal(expFees);
        expect(await eure.balanceOf(ctx.propOwner.address) - dev0).to.equal(expDust);
      });
    }
  });

  // ─── B. Cross-project isolation ───────────────────────────────────────────

  describe("B. cross-project isolation", function () {
    let A, B, attacker;
    beforeEach(async function () {
      attacker = signers[16];
      await fund(ctx.investor1); await fund(ctx.investor2); await fund(attacker);
      A = await createProject();
      B = await createProject();
      await buy(ctx.investor1, A, 10);
      await buy(ctx.investor2, B, 10);
    });

    it("activity in other projects between a burn and its confirmation changes nothing", async function () {
      const C = await createProject();
      await buy(attacker, C, 3);
      await buy(ctx.investor1, A, 990);           // sold out: completes without closing B and C
      await tf.connect(ctx.random).completeRaise(A);
      const oA = await tf.payoutOrders(A);
      // Before the burn, buys/recoveries elsewhere can't make A confirmable
      await buy(attacker, B, 7);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(A)).to.be.revertedWith("Burn not detected");
      await eure.moneriumBurn(tf.target, oA.amount);
      await buy(attacker, B, 4);
      await closeRaise(ctx, C);                   // C created last: every raise is closed now
      await tf.recoverFundsInvested(attacker.address, C); // C below threshold
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(A);
      expect(await eure.balanceOf(tf.target)).to.equal(await tf.totalHeld(eure.target));
      expect(await tf.totalHeld(eure.target)).to.equal(paidFor(21)); // B untouched
    });

    it("refunds of a cancelled project can never exceed what that project holds", async function () {
      await complete(A);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      const heldB = paidFor(10);
      await refund(ctx.investor1, A, false);
      expect(await tf.totalHeld(eure.target)).to.equal(heldB);
      expect(await eure.balanceOf(tf.target)).to.equal(heldB);
      await expect(tf.connect(ctx.investor1).claimRefund(A, 0)).to.be.revertedWith("Nothing to refund");
      await expect(tf.connect(ctx.investor2).claimRefund(A, 0)).to.be.revertedWith("Nothing to refund");
    });

    it("rights or tokens of project B can't be used to claim A's refund", async function () {
      await closeRaise(ctx, B);
      await tf.completeRaise(A);
      await tf.completeRaise(B); // queued
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      // investor2 has rights only in B
      await expect(tf.connect(ctx.investor2).claimRefund(A, 0)).to.be.revertedWith("Nothing to refund");
      // and holding B tokens doesn't help either: A's asset is pulled, which they don't have
      await tf.getInvestmentTokens(ctx.investor2.address, B);
      const ptB = await assetOf(B);
      await ptB.connect(ctx.investor2).approve(tf.target, E(10));
      await expect(tf.connect(ctx.investor2).claimRefund(A, 10)).to.be.reverted;
    });

    it("no-income (Common) tokens can't be returned for a refund", async function () {
      await complete(A);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      await tf.getInvestmentTokens(ctx.investor1.address, A);
      // Give away the income tokens; keep only the Common ones
      const pt = await assetOf(A);
      await kycApprove(ctx, attacker);
      await pt.connect(ctx.investor1).transfer(attacker.address, E(10));
      const common = await ethers.getContractAt("PropertyToken", (await tf.property(A)).assetNoIncome);
      await common.connect(ctx.investor1).approve(tf.target, E(10));
      await expect(tf.connect(ctx.investor1).claimRefund(A, 10)).to.be.reverted;
    });

    it("can't claim twice: by rights, then by the same tokens delivered later", async function () {
      await complete(A);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      await tf.connect(ctx.investor1).claimRefund(A, 0);
      await tf.getInvestmentTokens(ctx.investor1.address, A); // rights are gone: nothing delivered
      expect(await (await assetOf(A)).balanceOf(ctx.investor1.address)).to.equal(0);
      await expect(tf.connect(ctx.investor1).claimRefund(A, 0)).to.be.revertedWith("Nothing to refund");
    });

    it("forcing delivery of someone's tokens (griefing) doesn't take their refund away", async function () {
      await complete(A);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      await tf.connect(attacker).getInvestmentTokens(ctx.investor1.address, A);
      const before = await eure.balanceOf(ctx.investor1.address);
      await refund(ctx.investor1, A, true);
      expect(await eure.balanceOf(ctx.investor1.address) - before).to.equal(paidFor(10));
    });

    it("a new order can't be issued for a project whose hash collides with a live one", async function () {
      // A second Monerium token: same IBAN, same amount, same minute -> same message
      const eure2 = await (await ethers.getContractFactory("MockEURe")).deploy();
      await tf.connect(ctx.owner).addWhitelistedToken(eure2.target);
      await tf.connect(ctx.owner).setMoneriumToken(eure2.target, true);
      await fund(ctx.investor1, eure2);
      const X = await createProject({ token: eure2 });
      await buy(ctx.investor1, X, 10);
      const B2 = await createProject();
      await buy(ctx.investor1, B2, 10);
      await closeRaise(ctx, X); await closeRaise(ctx, B2);
      const t = Math.floor(((await now()) + 120) / 60) * 60;
      await ethers.provider.send("evm_setAutomine", [false]);
      await tf.connect(ctx.random).completeRaise(X);
      const tx2 = await tf.connect(ctx.random).completeRaise(B2);
      await setTime(t + 5);
      await ethers.provider.send("evm_mine", []);
      await ethers.provider.send("evm_setAutomine", [true]);
      // Same message for both: the second one is refused (no double approval), retried a minute later
      await expect(tx2.wait()).to.be.rejected;
      await increaseTime(60);
      await tf.connect(ctx.random).completeRaise(B2);
      expect((await tf.payoutOrders(B2)).hash).to.not.equal((await tf.payoutOrders(X)).hash);
    });
  });

  // ─── C. Refund economics ──────────────────────────────────────────────────

  describe("C. refund economics", function () {
    async function failedProject(holders) {
      const id = await createProject();
      for (const [who, n] of holders) { await fund(who); await buy(who, id, n); }
      await complete(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      return id;
    }

    it("claiming token by token pays exactly the same as claiming all at once", async function () {
      const id = await failedProject([[ctx.investor1, 7], [ctx.investor2, 7]]);
      await tf.getInvestmentTokens(ctx.investor1.address, id);
      const pt = await assetOf(id);
      await pt.connect(ctx.investor1).approve(tf.target, E(7));
      const b1 = await eure.balanceOf(ctx.investor1.address);
      for (let k = 0; k < 7; k++) await tf.connect(ctx.investor1).claimRefund(id, 1);
      const b2 = await eure.balanceOf(ctx.investor2.address);
      await tf.connect(ctx.investor2).claimRefund(id, 0);
      expect(await eure.balanceOf(ctx.investor1.address) - b1).to.equal(paidFor(7));
      expect(await eure.balanceOf(ctx.investor2.address) - b2).to.equal(paidFor(7));
    });

    it("many holders with odd amounts: the pool is paid out to the wei", async function () {
      const holders = signers.slice(10, 18).map((s, k) => [s, 1 + ((k * 7) % 11)]);
      const id = await failedProject(holders);
      const pool = await tf.refundPool(id);
      let total = 0n;
      for (const [who, n] of holders) {
        const b = await eure.balanceOf(who.address);
        await tf.connect(who).claimRefund(id, 0);
        const got = await eure.balanceOf(who.address) - b;
        expect(got).to.equal(paidFor(n));
        total += got;
      }
      expect(total).to.equal(pool);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
    });

    it("platform fee changed mid-raise: refunds stay within the pool, last claimer gets the rest", async function () {
      const id = await createProject();
      await fund(ctx.investor1); await fund(ctx.investor2);
      await buy(ctx.investor1, id, 5);
      await tf.connect(ctx.owner).setPlatformFee(0);
      await buy(ctx.investor2, id, 5);
      await complete(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      const pool = await tf.refundPool(id);
      await tf.connect(ctx.investor1).claimRefund(id, 0);
      await tf.connect(ctx.investor2).claimRefund(id, 0);
      expect(await tf.refundPool(id)).to.equal(0);
      expect(await tf.totalHeld(eure.target)).to.equal(0);
      expect(await eure.balanceOf(tf.target)).to.equal(0);
      expect(pool).to.equal(paidFor(5) + PRICE * 5n);
    });

    it("a seller can't claim for tokens it sold; the buyer can", async function () {
      const id = await failedProject([[ctx.investor1, 10]]);
      await tf.getInvestmentTokens(ctx.investor1.address, id);
      const pt = await assetOf(id);
      await kycApprove(ctx, ctx.random);
      await pt.connect(ctx.investor1).transfer(ctx.random.address, E(10));
      await pt.connect(ctx.investor1).approve(tf.target, E(10));
      await expect(tf.connect(ctx.investor1).claimRefund(id, 10)).to.be.reverted;
      await pt.connect(ctx.random).approve(tf.target, E(10));
      await tf.connect(ctx.random).claimRefund(id, 10);
    });
  });

  // ─── D. Time boundaries ───────────────────────────────────────────────────

  describe("D. time boundaries", function () {
    let id;
    beforeEach(async function () {
      await fund(ctx.investor1);
      id = await createProject();
      await buy(ctx.investor1, id, 10);
      await complete(id);
    });

    it("last second of the resubmit window: resubmit allowed, cancel refused", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      const rej = Number((await tf.payoutOrders(id)).rejectedAt);
      await setTime(rej + WINDOW);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
    });

    it("one second after the window: cancel allowed, resubmit refused", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      const rej = Number((await tf.payoutOrders(id)).rejectedAt);
      await setTime(rej + WINDOW + 1);
      await expect(tf.connect(ctx.owner).resubmitPayout(id)).to.be.revertedWith("Window closed");
      await tf.connect(ctx.owner).cancelFailedPayout(id);
    });

    it("exactly at the end of the window resubmit still works", async function () {
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      const rej = Number((await tf.payoutOrders(id)).rejectedAt);
      await setTime(rej + WINDOW);
      await tf.connect(ctx.owner).resubmitPayout(id);
    });

    it("timeout: one second early refused, on the second allowed", async function () {
      const o = await tf.payoutOrders(id);
      const deadline = Number(o.timestamp) - OFFSET + TIMEOUT;
      await setTime(deadline - 1);
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
      await setTime(deadline);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
    });

    it("after a resubmission the timeout restarts from the new order", async function () {
      await increaseTime(TIMEOUT - 2 * ONE_DAY);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.owner).resubmitPayout(id);
      await increaseTime(3 * ONE_DAY); // past the first order's timeout
      await expect(tf.connect(ctx.owner).cancelFailedPayout(id)).to.be.revertedWith("Not cancellable");
    });

    it("resubmitting in the same minute still produces a new, later message", async function () {
      const first = await tf.payoutOrders(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.owner).resubmitPayout(id);
      const second = await tf.payoutOrders(id);
      expect(second.timestamp).to.be.gt(first.timestamp);
      expect(second.hash).to.not.equal(first.hash);
    });
  });

  // ─── E. Access control and pause ──────────────────────────────────────────

  describe("E. access control and pause", function () {
    let id;
    beforeEach(async function () {
      await fund(ctx.investor1);
      id = await createProject();
      await buy(ctx.investor1, id, 10);
      await complete(id);
    });

    it("no outsider, investor or developer can drive the payout", async function () {
      for (const who of [ctx.random, ctx.investor1, ctx.propOwner, ctx.kycManager, ctx.pauserManager]) {
        await expect(tf.connect(who).confirmPayoutProcessed(id)).to.be.reverted;
        await expect(tf.connect(who).confirmPayoutRejected(id)).to.be.reverted;
        await expect(tf.connect(who).resubmitPayout(id)).to.be.reverted;
        await expect(tf.connect(who).cancelFailedPayout(id)).to.be.reverted;
        if (who !== ctx.propOwner) await expect(tf.connect(who).claimPayoutOnChain(id)).to.be.reverted;
        await expect(tf.connect(who).approveMoneriumLink()).to.be.reverted;
        await expect(tf.connect(who).setMoneriumToken(eure.target, false)).to.be.reverted;
      }
    });

    it("pause doesn't stop recording Monerium's final state, resubmitting or cancelling", async function () {
      await ctx.hestyAC.connect(ctx.pauserManager).pause();
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await tf.connect(ctx.owner).resubmitPayout(id);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(id);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(id);
      // Refunds wait for unpause
      await expect(tf.connect(ctx.investor1).claimRefund(id, 0)).to.be.reverted;
    });

    it("disabling the Monerium token later doesn't break a live order", async function () {
      await tf.connect(ctx.owner).setMoneriumToken(eure.target, false);
      const o = await tf.payoutOrders(id);
      expect(await tf.isValidSignature(o.hash, "0x")).to.equal("0x1626ba7e");
      await eure.moneriumBurn(tf.target, o.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(id);
    });
  });

  // ─── F. Residual risks (documented behaviour) ────────────────────────────

  describe("F. residual risks (documented, need trust or a Monerium commitment)", function () {
    beforeEach(async function () {
      await fund(ctx.investor1); await fund(ctx.investor2);
    });

    it("RISK: a burn after a timeout cancellation is taken from other projects' EURe", async function () {
      const A = await createProject();
      await buy(ctx.investor1, A, 10);
      await complete(A);
      const oA = await tf.payoutOrders(A);
      await increaseTime(TIMEOUT + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);   // no final state in 30 days
      await tf.connect(ctx.investor1).claimRefund(A, 0);   // A's investors refunded
      const B = await createProject();
      await buy(ctx.investor2, B, 10);
      await eure.moneriumBurn(tf.target, oA.amount);        // Monerium executes A late
      // The escrow is now short of B's money
      expect(await eure.balanceOf(tf.target)).to.be.lt(await tf.totalHeld(eure.target));
      await complete(B);
      // ... and B's order can be "confirmed" without B ever being burned
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(B);
    });

    it("RISK: confirming processed for a burned-then-rejected order leaves the re-mint orphaned", async function () {
      const A = await createProject();
      await buy(ctx.investor1, A, 10);
      await complete(A);
      const oA = await tf.payoutOrders(A);
      await eure.moneriumBurn(tf.target, oA.amount);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await tf.connect(ctx.fundsManager).confirmPayoutProcessed(A); // wrong report, accepted (burn seen)
      await eure.mint(tf.target, oA.amount);                        // Monerium mints it back
      expect(await eure.balanceOf(tf.target) - await tf.totalHeld(eure.target)).to.equal(oA.amount);
    });

    it("RISK: EURe sent to the escrow worth at least an order hides that order's burn", async function () {
      const A = await createProject();
      await buy(ctx.investor1, A, 10);
      await complete(A);
      const oA = await tf.payoutOrders(A);
      await eure.mint(tf.target, oA.amount); // donation of a full order
      await eure.moneriumBurn(tf.target, oA.amount);
      await expect(tf.connect(ctx.fundsManager).confirmPayoutProcessed(A)).to.be.revertedWith("Burn not detected");
      // Only exit: the timeout cancellation, refunding investors with the donor's money
      await increaseTime(TIMEOUT + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
    });

    it("BY DESIGN: revenue can still be distributed after a failed payout", async function () {
      const A = await createProject();
      await buy(ctx.investor1, A, 10);
      await complete(A);
      await tf.getInvestmentTokens(ctx.investor1.address, A);
      await tf.connect(ctx.fundsManager).confirmPayoutRejected(A);
      await increaseTime(WINDOW + 60);
      await tf.connect(ctx.owner).cancelFailedPayout(A);
      await refund(ctx.investor1, A, true); // tokens back in the escrow
      await eure.mint(ctx.propOwner.address, E(100));
      await eure.connect(ctx.propOwner).approve(tf.target, E(100));
      await tf.connect(ctx.propOwner).distributeRevenue(A, E(100)); // still allowed
    });

    it("FIX: nobody can point ownerExchAddr at the escrow itself", async function () {
      const A = await createProject();
      await expect(tf.connect(ctx.propOwner).setNewPropertyOwnerReceiverAddress(A, tf.target))
        .to.be.revertedWith("Address must be valid");
      await tf.connect(ctx.propOwner).createProperty(
        1000, 1000, 1000, PRICE, THRESHOLD, eure.target, eure.target, "P", "P");
      const B = Number(await tf.propertyCounter()) - 1;
      await expect(tf.connect(ctx.owner).setNewPropertyOwnerReceiverAddress(B, tf.target))
        .to.be.revertedWith("Address must be valid");
    });
  });
});
