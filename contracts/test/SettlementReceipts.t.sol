// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {SettlementReceipts} from "../src/SettlementReceipts.sol";

contract SettlementReceiptsTest is Test {
    SettlementReceipts internal registry;
    address internal registrar = address(0xA11CE);
    address internal payer = address(0xB0B);
    address internal payee = address(0xCAFE);

    bytes32 internal constant DIGEST = keccak256("mandate-1");
    bytes32 internal constant TERMS = keccak256("terms-1");
    bytes32 internal constant FLOW = keccak256("flow-1");
    bytes32 internal constant ASSET = keccak256("USDT");

    function setUp() public {
        registry = new SettlementReceipts(registrar);
    }

    function receipt(uint256 amount) internal view returns (SettlementReceipts.Receipt memory) {
        return SettlementReceipts.Receipt({
            mandateDigest: DIGEST,
            termsDigest: TERMS,
            flowId: FLOW,
            payer: payer,
            payee: payee,
            amountMinor: amount,
            asset: ASSET,
            settledAt: uint64(block.timestamp)
        });
    }

    function test_registrarAnchorsAndAnyoneVerifies() public {
        vm.prank(registrar);
        registry.anchor(receipt(420_000));

        assertTrue(registry.recorded(DIGEST));
        assertTrue(registry.verify(DIGEST, payer, payee, 420_000));

        SettlementReceipts.Receipt memory stored = registry.get(DIGEST);
        assertEq(stored.amountMinor, 420_000);
        assertEq(stored.payer, payer);
        assertEq(stored.payee, payee);
        assertEq(stored.asset, ASSET);
    }

    function test_verifyRejectsAWrongAmount() public {
        vm.prank(registrar);
        registry.anchor(receipt(420_000));

        // The receipt exists, but not for this amount: a payer cannot claim a different price.
        assertFalse(registry.verify(DIGEST, payer, payee, 25_000_000));
    }

    function test_verifyRejectsAWrongPayee() public {
        vm.prank(registrar);
        registry.anchor(receipt(420_000));

        assertFalse(registry.verify(DIGEST, payer, address(0xDEAD), 420_000));
    }

    function test_onlyRegistrarMayAnchor() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(
            abi.encodeWithSelector(SettlementReceipts.NotRegistrar.selector, address(0xBAD))
        );
        registry.anchor(receipt(420_000));
    }

    function test_cannotAnchorTheSameMandateTwice() public {
        vm.startPrank(registrar);
        registry.anchor(receipt(420_000));
        vm.expectRevert(
            abi.encodeWithSelector(SettlementReceipts.AlreadyRecorded.selector, DIGEST)
        );
        registry.anchor(receipt(420_000));
        vm.stopPrank();
    }

    function test_rejectsZeroAmount() public {
        vm.prank(registrar);
        vm.expectRevert(SettlementReceipts.ZeroAmount.selector);
        registry.anchor(receipt(0));
    }

    function test_rejectsZeroAddresses() public {
        SettlementReceipts.Receipt memory r = receipt(1);
        r.payee = address(0);
        vm.prank(registrar);
        vm.expectRevert(SettlementReceipts.ZeroAddress.selector);
        registry.anchor(r);
    }

    function test_unknownReceiptRevertsOnRead() public {
        vm.expectRevert(
            abi.encodeWithSelector(SettlementReceipts.UnknownReceipt.selector, keccak256("nope"))
        );
        registry.get(keccak256("nope"));
    }

    function test_emitsTheReceipt() public {
        vm.prank(registrar);
        vm.expectEmit(true, true, true, true);
        emit SettlementReceipts.ReceiptAnchored(DIGEST, payer, payee, 420_000, FLOW);
        registry.anchor(receipt(420_000));
    }
}
