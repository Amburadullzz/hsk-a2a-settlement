// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {SettlementReceipts} from "../src/SettlementReceipts.sol";

/**
 * Deploy the receipt registry.
 *
 *   export DEPLOYER_KEY=0x...        # funded on the target chain
 *   export REGISTRAR=0x...           # the backend address that anchors receipts
 *   forge script script/Deploy.s.sol --rpc-url $HSK_RPC --broadcast
 *
 * HSK Chain: testnet https://testnet.hsk.xyz (chain 133), mainnet https://mainnet.hsk.xyz (chain 177).
 */
contract Deploy is Script {
    function run() external returns (SettlementReceipts registry) {
        uint256 deployerKey = vm.envUint("DEPLOYER_KEY");
        address registrar = vm.envAddress("REGISTRAR");

        vm.startBroadcast(deployerKey);
        registry = new SettlementReceipts(registrar);
        vm.stopBroadcast();

        console.log("SettlementReceipts deployed at", address(registry));
        console.log("registrar", registrar);
        console.log("chain id", block.chainid);
    }
}
