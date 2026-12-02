// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @dev Test double for a callback proxy: injects the reactive address into the first argument of the
///      payload exactly like the real proxy, then calls the target. Test-only.
contract MockProxy {
    uint256 public debtOf;

    function setDebt(uint256 d) external {
        debtOf = d;
    }

    function debt(address) external view returns (uint256) {
        return debtOf;
    }

    function deliver(address target, address reactive, bytes calldata payload)
        external
        returns (bool ok, bytes memory ret)
    {
        bytes memory injected = abi.encodePacked(payload[0:4], abi.encode(reactive), payload[36:]);
        (ok, ret) = target.call(injected);
    }

    /// @dev Delivery from an arbitrary caller path used to test spoofing (no injection).
    function raw(address target, bytes calldata payload) external returns (bool ok, bytes memory ret) {
        (ok, ret) = target.call(payload);
    }

    receive() external payable { }
}
