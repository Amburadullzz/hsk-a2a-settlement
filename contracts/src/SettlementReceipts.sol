// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title SettlementReceipts
 * @notice Anchors the receipt of one HSP settlement on HSK Chain.
 *
 * The agents keep their own ledgers, and the HSP gateway keeps the authoritative payment state. This
 * contract adds the one thing neither of them gives a third party: a receipt that a payer and a payee
 * both point at, written once, that cannot be edited afterwards. A dispute becomes "does this digest
 * verify" instead of two databases disagreeing.
 *
 * Only the registrar (the merchant backend that runs the payer agent) may anchor, and a digest can be
 * anchored exactly once. The contract holds no funds and moves no money: settlement stays in HSP.
 */
contract SettlementReceipts {
    struct Receipt {
        bytes32 mandateDigest; // EIP-712 digest the payer signed
        bytes32 termsDigest; // keccak256 of the signed terms
        bytes32 flowId; // keccak256 of the HSP flow id
        address payer;
        address payee;
        uint256 amountMinor;
        bytes32 asset; // keccak256 of the asset symbol, e.g. "USDT"
        uint64 settledAt;
    }

    /// @notice The only address allowed to anchor receipts.
    address public immutable registrar;

    mapping(bytes32 => Receipt) private _receipts;

    /// @notice True once a mandate digest has been anchored.
    mapping(bytes32 => bool) public recorded;

    event ReceiptAnchored(
        bytes32 indexed mandateDigest,
        address indexed payer,
        address indexed payee,
        uint256 amountMinor,
        bytes32 flowId
    );

    error NotRegistrar(address caller);
    error AlreadyRecorded(bytes32 mandateDigest);
    error ZeroAddress();
    error ZeroAmount();
    error UnknownReceipt(bytes32 mandateDigest);

    constructor(address registrar_) {
        if (registrar_ == address(0)) revert ZeroAddress();
        registrar = registrar_;
    }

    /**
     * @notice Write one settlement receipt.
     * @dev Reverts on a duplicate digest, so a retried anchor can never create two receipts for one
     * payment. The caller supplies every field; nothing is inferred, so the receipt says exactly what
     * the agents agreed to.
     */
    function anchor(Receipt calldata receipt) external {
        if (msg.sender != registrar) revert NotRegistrar(msg.sender);
        if (receipt.mandateDigest == bytes32(0)) revert UnknownReceipt(receipt.mandateDigest);
        if (recorded[receipt.mandateDigest]) revert AlreadyRecorded(receipt.mandateDigest);
        if (receipt.payer == address(0) || receipt.payee == address(0)) revert ZeroAddress();
        if (receipt.amountMinor == 0) revert ZeroAmount();

        _receipts[receipt.mandateDigest] = receipt;
        recorded[receipt.mandateDigest] = true;

        emit ReceiptAnchored(
            receipt.mandateDigest,
            receipt.payer,
            receipt.payee,
            receipt.amountMinor,
            receipt.flowId
        );
    }

    /// @notice Read a receipt back. Reverts rather than returning an empty struct.
    function get(bytes32 mandateDigest) external view returns (Receipt memory) {
        if (!recorded[mandateDigest]) revert UnknownReceipt(mandateDigest);
        return _receipts[mandateDigest];
    }

    /**
     * @notice The check a counterparty actually runs: does an anchored receipt exist for this exact
     * payment, to this payee, for this amount?
     */
    function verify(
        bytes32 mandateDigest,
        address payer,
        address payee,
        uint256 amountMinor
    ) external view returns (bool) {
        if (!recorded[mandateDigest]) return false;
        Receipt memory receipt = _receipts[mandateDigest];
        return receipt.payer == payer && receipt.payee == payee && receipt.amountMinor == amountMinor;
    }
}
