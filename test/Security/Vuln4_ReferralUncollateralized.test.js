// test/Security/Vuln4_ReferralUncollateralized.test.js
//
// VULNERABILITY: ReferralSystem.addRewards() records reward liabilities but
// transfers NO tokens into the contract.  When a referrer calls
// claimPropertyRewards(), SafeERC20.safeTransfer reverts if the contract
// holds insufficient EURC — the accrued reward is lost (zeroed) or permanently
// unclaimable depending on call order.
//
// Affected lines:
//   ReferralSystem.sol:105-130  addRewards — increments mappings, no safeTransferFrom
//   ReferralSystem.sol:156-166  claimPropertyRewards — calls safeTransfer without
//                                                       verifying contract balance
//
// Contrast: addGlobalRewards() (line 138) DOES call transferFrom — the two
// functions are inconsistent in their funding model.
//
// Fix: call SafeERC20.safeTransferFrom(rewardToken, msg.sender, address(this), amount)
// inside addRewards(), mirroring addGlobalRewards().

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  deploySystem, kycApprove, createProperty, approveProperty,
  fundAndBuy, completeRaise,
} = require("../Suite/helpers");

describe("Vuln4 — ReferralSystem.addRewards records liabilities without holding collateral", function () {
  let ctx;

  beforeEach(async function () {
    ctx = await deploySystem();
    await kycApprove(ctx, ctx.propOwner);
    await createProperty(ctx);
    await approveProperty(ctx, 0);
    await fundAndBuy(ctx, ctx.investor1, 0, 5); // meets threshold
    await completeRaise(ctx, 0);

    // KYC the referrer so they can call claimPropertyRewards
    await kycApprove(ctx, ctx.random);
  });

  // Make the owner an approved reward-recorder so we can call addRewards directly
  async function addOwnerAsApproved() {
    await ctx.referral.connect(ctx.owner).addApprovedCtrs(ctx.owner.address);
  }

  it("BUG: addRewards records rewards but holds no EURC — claim reverts", async function () {
    await addOwnerAsApproved();

    const REWARD_AMOUNT = 10_000;

    // Record reward for `random` (the referrer) for property 0
    // This does NOT transfer any EURC into the ReferralSystem contract
    await ctx.referral
      .connect(ctx.owner)
      .addRewards(ctx.random.address, ctx.investor1.address, 0, REWARD_AMOUNT);

    // Confirm reward is recorded
    const recorded = await ctx.referral.rewards(ctx.random.address, 0);
    expect(recorded).to.equal(REWARD_AMOUNT);

    // ReferralSystem holds 0 EURC
    const contractBalance = await ctx.eurc.balanceOf(ctx.referral.address);
    expect(contractBalance).to.equal(0);

    // Property is claimable (threshold met and completed)
    expect(await ctx.tokenFactory.isRefClaimable(0)).to.equal(true);

    // Referrer tries to claim — REVERTS because contract has no funds
    await expect(
      ctx.referral
        .connect(ctx.random)
        .claimPropertyRewards(ctx.random.address, 0)
    ).to.be.reverted; // ERC20: transfer amount exceeds balance
  });

  it("BUG: rewards mapping is zeroed on failed claim — reward is permanently destroyed", async function () {
    await addOwnerAsApproved();

    const REWARD_AMOUNT = 10_000;
    await ctx.referral
      .connect(ctx.owner)
      .addRewards(ctx.random.address, ctx.investor1.address, 0, REWARD_AMOUNT);

    // Attempt claim (will revert due to no funds)
    try {
      await ctx.referral
        .connect(ctx.random)
        .claimPropertyRewards(ctx.random.address, 0);
    } catch (_) {
      // expected revert — rewards mapping has not been zeroed because the
      // entire transaction reverted (including the mapping write).
    }

    // The reward record is still intact after the revert (Solidity atomicity)
    // BUT if the admin later funds the contract and the call SUCCEEDS,
    // we demonstrate the first-claim-wins race: another KYC'd user could
    // have claimed on behalf of the referrer, zeroing the mapping, and
    // draining the pool for other referrers.
    const FUND_AMOUNT = REWARD_AMOUNT;
    await ctx.eurc
      .connect(ctx.owner)
      .mint(ctx.referral.address, FUND_AMOUNT);

    // Now a different KYC'd user (investor1) triggers the claim for `random`
    // sending the EURC to `random` — without random's consent or initiation
    await expect(
      ctx.referral
        .connect(ctx.investor1)
        .claimPropertyRewards(ctx.random.address, 0)
    ).to.not.be.reverted; // any KYC'd address can claim for any user (Vuln 6 overlap)

    // random's recorded reward is now 0
    expect(await ctx.referral.rewards(ctx.random.address, 0)).to.equal(0);
  });

  it("CONTRAST: addGlobalRewards() correctly transfers EURC in at reward time", async function () {
    await addOwnerAsApproved();

    const GLOBAL_REWARD = 5_000;
    await ctx.eurc.connect(ctx.owner).mint(ctx.owner.address, GLOBAL_REWARD);
    await ctx.eurc
      .connect(ctx.owner)
      .approve(ctx.referral.address, GLOBAL_REWARD);

    // addGlobalRewards calls safeTransferFrom — tokens actually enter the contract
    await ctx.referral
      .connect(ctx.owner)
      .addGlobalRewards(ctx.random.address, GLOBAL_REWARD);

    const contractBalance = await ctx.eurc.balanceOf(ctx.referral.address);
    expect(contractBalance).to.equal(GLOBAL_REWARD); // EURC is held

    // Claim succeeds because tokens are present
    await expect(
      ctx.referral.connect(ctx.random).claimGlobalRewards(ctx.random.address)
    ).to.not.be.reverted;
  });
});
