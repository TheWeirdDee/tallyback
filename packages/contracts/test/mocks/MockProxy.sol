// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @dev Test double for a callback proxy: injects the reactive address into the first argument of the
///      payload exactly like the real proxy, then calls the target. Test-only.
///
///      The live relayer sends each delivery with the callback's `gasLimit` as the whole transaction gas,
///      and the real proxy keeps a large share of it for its own work. Measured on Base Sepolia and
///      Unichain Sepolia (Dec 2026) by simulating failed deliveries with more gas: a delivery succeeds
///      only when `gasLimit >= escrow execution gas + ~178,000`. This double forwards
///      `gasLimit - PROXY_OVERHEAD` to the target, so a callback gas limit that is too small for the
///      escrow fails here as it does live.
contract MockProxy {
    uint256 public constant PROXY_OVERHEAD = 180_000;

    uint256 public debtOf;
    /// @notice Gas the target consumed in the last metered delivery.
    uint256 public lastUsed;

    function setDebt(uint256 d) external {
        debtOf = d;
    }

    function debt(address) external view returns (uint256) {
        return debtOf;
    }

    /// @dev Unmetered delivery for hand-built payloads in adversarial tests.
    function deliver(address target, address reactive, bytes calldata payload)
        external
        returns (bool ok, bytes memory ret)
    {
        (ok, ret) = target.call(_inject(reactive, payload));
    }

    /// @dev Delivery under the live gas constraint: the target gets `gasLimit - PROXY_OVERHEAD`.
    function deliverMetered(address target, address reactive, bytes calldata payload, uint64 gasLimit)
        external
        returns (bool ok, bytes memory ret)
    {
        if (gasLimit <= PROXY_OVERHEAD) return (false, bytes("gas limit below proxy overhead"));
        bytes memory injected = _inject(reactive, payload);
        uint256 forward = gasLimit - PROXY_OVERHEAD;
        uint256 g = gasleft();
        (ok, ret) = target.call{ gas: forward }(injected);
        lastUsed = g - gasleft();
    }

    function _inject(address reactive, bytes calldata payload) private pure returns (bytes memory) {
        return abi.encodePacked(payload[0:4], abi.encode(reactive), payload[36:]);
    }

    /// @dev Delivery from an arbitrary caller path used to test spoofing (no injection).
    function raw(address target, bytes calldata payload) external returns (bool ok, bytes memory ret) {
        (ok, ret) = target.call(payload);
    }

    receive() external payable { }
}
