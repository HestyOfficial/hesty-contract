// test/Security/Vuln1_BlacklistBypass.test.js
//
// VULNERABILITY (FIXED): PropertyToken.transfer / transferFrom only checked
// `to` for blacklist/KYC — the sender (msg.sender in transfer, `from` in
// transferFrom) was never validated, letting a blacklisted holder move
// tokens freely.
//
// Fix applied: transfer() now also requires whenNotBlackListed(msg.sender);
// transferFrom() now also requires whenNotBlackListed(from) and
// whenKYCApproved(from).
//
// Affected lines: PropertyToken.sol transfer() / transferFrom()

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  deploySystem, kycApprove, createProperty, approveProperty,
  fundAndBuy, completeRaise, getPropertyToken,
} = require("../Suite/helpers");

describe("Vuln1 — Blacklist bypass in PropertyToken transfer (FIXED)", function () {
  let ctx, pt;

  beforeEach(async function () {
    ctx = await deploySystem();
    await kycApprove(ctx, ctx.propOwner);
    await createProperty(ctx);
    await approveProperty(ctx, 0);
    // Both investors buy tokens and get KYC so they can receive PropertyTokens
    await fundAndBuy(ctx, ctx.investor1, 0, 5);
    await fundAndBuy(ctx, ctx.investor2, 0, 5);
    await completeRaise(ctx, 0);
    pt = await getPropertyToken(ctx, 0);
    // Deliver tokens to both investors
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor1.address, 0);
    await ctx.tokenFactory.getInvestmentTokens(ctx.investor2.address, 0);
  });

  // ─── Part A: direct transfer() ────────────────────────────────────────────

  describe("transfer() — sender blacklist enforced", function () {
    it("FIXED: blacklisted holder can no longer call transfer()", async function () {
      const balBefore = await pt.balanceOf(ctx.investor1.address);
      expect(balBefore).to.equal(ethers.parseEther("5"));

      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor1.address);

      await expect(
        pt.connect(ctx.investor1).transfer(ctx.investor2.address, ethers.parseEther("1"))
      ).to.be.revertedWith("Blacklisted");

      expect(await pt.balanceOf(ctx.investor1.address)).to.equal(balBefore);
    });

    it("CONTRAST: transfer() still correctly blocks a blacklisted RECIPIENT", async function () {
      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor2.address);

      await expect(
        pt
          .connect(ctx.investor1)
          .transfer(ctx.investor2.address, ethers.parseEther("1"))
      ).to.be.revertedWith("Blacklisted");
    });
  });

  // ─── Part B: transferFrom() ────────────────────────────────────────────────

  describe("transferFrom() — from-address blacklist/KYC enforced", function () {
    it("FIXED: approved spender can no longer drain a blacklisted holder via transferFrom()", async function () {
      await pt
        .connect(ctx.investor1)
        .approve(ctx.owner.address, ethers.MaxUint256);

      await ctx.hestyAC
        .connect(ctx.blacklistManager)
        .blacklistUser(ctx.investor1.address);

      const balBefore = await pt.balanceOf(ctx.investor1.address);

      await expect(
        pt
          .connect(ctx.owner)
          .transferFrom(ctx.investor1.address, ctx.investor2.address, ethers.parseEther("1"))
      ).to.be.revertedWith("Blacklisted");

      expect(await pt.balanceOf(ctx.investor1.address)).to.equal(balBefore);
    });

    it("FIXED: a non-KYC holder's tokens can no longer be transferred out via transferFrom()", async function () {
      await pt
        .connect(ctx.investor1)
        .approve(ctx.owner.address, ethers.MaxUint256);

      // Revoke investor1's KYC (simulate regulatory de-registration)
      await ctx.hestyAC.connect(ctx.kycManager).revertUserKYC(ctx.investor1.address);

      const balBefore = await pt.balanceOf(ctx.investor2.address);

      await expect(
        pt
          .connect(ctx.owner)
          .transferFrom(ctx.investor1.address, ctx.investor2.address, ethers.parseEther("1"))
      ).to.be.revertedWith("No KYC Made");

      expect(await pt.balanceOf(ctx.investor2.address)).to.equal(balBefore);
    });
  });
});
