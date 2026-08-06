// test/Security/Vuln2_CapBypass.test.js
//
// VULNERABILITY: `amountToSell` is stored in WEI (amount * 1e18) but `raised`
// is incremented in WHOLE TOKENS.  The guard
//   require(p.raised + amount <= p.amountToSell)
// never triggers until `raised` exceeds 1e21 — an astronomically unreachable
// value for any realistic token count.  An investor can buy far more tokens
// than the property intended to sell.
//
// Affected lines:
//   TokenFactory.sol:228  property[...] = PropertyInfo(... amount * 1 ether ...)
//   TokenFactory.sol:273  require(p.raised + amount <= p.amountToSell, "Too much raised")
//   TokenFactory.sol:294  p.raised += amount;
//
// Impact: rightForTokens can exceed the total PropertyToken supply, causing
//         later getInvestmentTokens calls to revert while the investor's EURC
//         has already been forwarded to the property owner via completeRaise.
//
// Fix: store `amountToSell = amount` (whole tokens) and compare consistently,
//      OR convert the guard to compare raised * 1e18 against amountToSell.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  deploySystem, kycApprove, createProperty, approveProperty,
  completeRaise, PROP,
} = require("../Suite/helpers");

describe("Vuln2 — amountToSell unit mismatch / cap bypass", function () {
  let ctx;

  beforeEach(async function () {
    ctx = await deploySystem();
    await kycApprove(ctx, ctx.propOwner);
    await createProperty(ctx);          // PROP.amount = 1000 → amountToSell = 1000e18
    await approveProperty(ctx, 0);
    await kycApprove(ctx, ctx.investor1);
  });

  // Helper: fund investor1 and buy `tokenAmt` tokens
  async function buy(tokenAmt) {
    const cost  = tokenAmt * PROP.tokenPrice;
    const fee   = Math.floor(cost * 300 / 10_000);
    const total = cost + fee;
    await ctx.eurc.connect(ctx.owner).mint(ctx.investor1.address, total * 2);
    await ctx.eurc
      .connect(ctx.investor1)
      .approve(ctx.tokenFactory.address, ethers.MaxUint256);
    await ctx.tokenFactory
      .connect(ctx.investor1)
      .buyTokens(ctx.investor1.address, 0, tokenAmt, ethers.ZeroAddress);
  }

  it("BUG: buying 2× the supply (2000 tokens) bypasses the 'Too much raised' guard", async function () {
    const OVER_BUY = 2000; // 2× PROP.amount=1000

    // Expected: require(raised + 2000 <= amountToSell) should REVERT.
    // amountToSell = 1000 * 1e18.  raised + 2000 = 2000 which is << 1e21.
    // Actual:   the require PASSES — no revert.
    await expect(buy(OVER_BUY)).to.not.be.reverted; // <-- BUG

    // Confirm accounting: rightForTokens = 2000 but only 1000 tokens were minted
    const right = await ctx.tokenFactory.rightForTokens(ctx.investor1.address, 0);
    expect(right).to.equal(2000);
    expect(right).to.be.gt(PROP.amount); // exceeds total supply
  });

  it("BUG: investor funds are lost — EURC sent to owner but tokens unclaimable", async function () {
    const OVER_BUY = 2000;
    await buy(OVER_BUY);

    // completeRaise succeeds (raised * price = 200 000 >= threshold 500)
    await completeRaise(ctx, 0);

    // Investor's EURC has been forwarded to treasury / property owner.
    // Now investor tries to claim 2000 * 1e18 tokens — but only 1000 * 1e18 exist.
    await expect(
      ctx.tokenFactory.getInvestmentTokens(ctx.investor1.address, 0)
    ).to.be.reverted; // ERC20: transfer amount exceeds balance

    // Confirm: investor has no property tokens despite having paid
    const pt = await (async () => {
      const prop = await ctx.tokenFactory.property(0);
      const PT = await ethers.getContractFactory("PropertyToken");
      return PT.attach(prop.asset);
    })();
    expect(await pt.balanceOf(ctx.investor1.address)).to.equal(0);

    // And rightForTokens is still 2000 — the contract has lost accounting coherence
    expect(
      await ctx.tokenFactory.rightForTokens(ctx.investor1.address, 0)
    ).to.equal(2000);
  });

  it("BUG: the cap only triggers at ~1e21 tokens — effectively unreachable", async function () {
    // A realistic large purchase (e.g. 100 000 tokens — 100× the supply)
    // should revert with "Too much raised".  It does not.
    const HUGE = 100_000;
    const cost  = HUGE * PROP.tokenPrice;
    const total = cost + Math.floor(cost * 300 / 10_000);
    await ctx.eurc.connect(ctx.owner).mint(ctx.investor1.address, total * 2);
    await ctx.eurc
      .connect(ctx.investor1)
      .approve(ctx.tokenFactory.address, ethers.MaxUint256);

    await expect(
      ctx.tokenFactory
        .connect(ctx.investor1)
        .buyTokens(ctx.investor1.address, 0, HUGE, ethers.ZeroAddress)
    ).to.not.be.reverted; // <-- BUG: 100× supply passes the guard
  });
});
