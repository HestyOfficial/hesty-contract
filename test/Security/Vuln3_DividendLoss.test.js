// test/Security/Vuln3_DividendLoss.test.js
//
// ORIGINAL VULNERABILITY (now fixed): distributeRevenue() could be called
// before every buyer had claimed their tokens via getInvestmentTokens().
// Because PropertyToken.transfer() snaps a recipient's dividend checkpoint
// to the current dividendPerToken the moment tokens are delivered, any
// revenue distributed before delivery was permanently unclaimable by that
// investor, and the corresponding EURC got stuck in TokenFactory with no
// recovery path.
//
// FIX: TokenFactory now tracks `delivered[id]` — the running total of income
// tokens actually handed out via getInvestmentTokens — and distributeRevenue()
// requires `delivered[id] == p.raised` before it will run. Revenue can no
// longer be distributed while any buyer's tokens are still sitting unclaimed
// in the factory.
//
// Affected code:
//   TokenFactory.sol  distributeRevenue — require(delivered[id] == p.raised, "Not all tokens claimed")
//   TokenFactory.sol  getInvestmentTokens — delivered[id] += rightForTokens[user][id]

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  deploySystem, kycApprove, createProperty, approveProperty,
  fundAndBuy, completeRaise, getPropertyToken,
} = require("../Suite/helpers");

describe("Vuln3 — Dividends distributed before token delivery (FIXED)", function () {
  let ctx, pt;

  const REVENUE = 50_000; // > BASIS_POINTS (10 000), so distributionRewards() accepts it

  beforeEach(async function () {
    ctx = await deploySystem();
    await kycApprove(ctx, ctx.propOwner);
    await createProperty(ctx);
    await approveProperty(ctx, 0);
    // investor1 buys 5 tokens (enough to meet threshold)
    await fundAndBuy(ctx, ctx.investor1, 0, 5);
    await completeRaise(ctx, 0);
    pt = await getPropertyToken(ctx, 0);
  });

  async function fundAndApproveRevenue(amount) {
    await ctx.eurc.connect(ctx.owner).mint(ctx.owner.address, amount);
    await ctx.eurc.connect(ctx.owner).approve(ctx.tokenFactory.address, amount);
  }

  it("FIXED: distributeRevenue reverts while investor1's tokens are still unclaimed", async function () {
    await fundAndApproveRevenue(REVENUE);

    await expect(
      ctx.tokenFactory.connect(ctx.owner).distributeRevenue(0, REVENUE)
    ).to.be.revertedWith("Not all tokens claimed");

    // No dividends were accrued, and no EURC got stuck in TokenFactory
    expect(await pt.dividendPerToken()).to.equal(0);
  });

  it("FIXED: distributeRevenue still reverts if only SOME buyers have claimed", async function () {
    // Use a fresh property (propId 1) so both buyers purchase before the raise completes
    await createProperty(ctx);
    await approveProperty(ctx, 1);
    await kycApprove(ctx, ctx.investor2);
    await fundAndBuy(ctx, ctx.investor1, 1, 5);
    await fundAndBuy(ctx, ctx.investor2, 1, 5); // second buyer, raised = 10
    await completeRaise(ctx, 1);

    // Only investor1 claims — investor2's tokens remain unclaimed
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor1.address, 1);

    await fundAndApproveRevenue(REVENUE);
    await expect(
      ctx.tokenFactory.connect(ctx.owner).distributeRevenue(1, REVENUE)
    ).to.be.revertedWith("Not all tokens claimed");
  });

  it("FIXED: once all buyers claim, distributeRevenue succeeds and dividends are correct", async function () {
    // investor1 claims their tokens first
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor1.address, 0);
    expect(await pt.balanceOf(ctx.investor1.address)).to.equal(
      ethers.parseEther("5")
    );

    await fundAndApproveRevenue(REVENUE);
    await ctx.tokenFactory.connect(ctx.owner).distributeRevenue(0, REVENUE);

    const eurcBefore = await ctx.eurc.balanceOf(ctx.investor1.address);
    await ctx.tokenFactory.claimInvestmentReturns(ctx.investor1.address, 0);
    const eurcAfter = await ctx.eurc.balanceOf(ctx.investor1.address);

    const claimed = Number(eurcAfter - eurcBefore);
    // investor1 holds 5/1000 = 0.5% of supply → should earn REVENUE * 0.5% = 250 EURC
    const expectedDividend = Math.floor(REVENUE * 5 / 1000);
    expect(expectedDividend).to.equal(250);
    expect(claimed).to.be.closeTo(expectedDividend, 1);

    // No EURC is stuck in TokenFactory
    expect(await ctx.eurc.balanceOf(ctx.tokenFactory.address)).to.equal(0);
  });
});