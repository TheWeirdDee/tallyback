// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title WorkQueue
/// @notice Bounded-cost binary min-heap keyed by a `uint64` time. Keys are packed four per slot.
///         Entries are never removed out of order: stale entries are invalidated lazily by the caller
///         when they reach the top, so no operation scans the queue.
library WorkQueue {
    struct Heap {
        uint64[] keys;
        bytes32[] ids;
    }

    function length(Heap storage h) internal view returns (uint256) {
        return h.ids.length;
    }

    /// @return key the smallest key; ids[0]. Reverts on empty heap via array bounds.
    function peek(Heap storage h) internal view returns (uint64 key, bytes32 id) {
        key = h.keys[0];
        id = h.ids[0];
    }

    function push(Heap storage h, uint64 key, bytes32 id) internal {
        uint256 i = h.ids.length;
        h.keys.push(key);
        h.ids.push(id);
        while (i > 0) {
            uint256 parent = (i - 1) / 2;
            uint64 pk = h.keys[parent];
            if (pk <= key) break;
            h.keys[i] = pk;
            h.ids[i] = h.ids[parent];
            i = parent;
        }
        h.keys[i] = key;
        h.ids[i] = id;
    }

    function pop(Heap storage h) internal returns (uint64 key, bytes32 id) {
        uint256 n = h.ids.length;
        key = h.keys[0];
        id = h.ids[0];
        uint64 lastKey = h.keys[n - 1];
        bytes32 lastId = h.ids[n - 1];
        h.keys.pop();
        h.ids.pop();
        n -= 1;
        if (n == 0) return (key, id);

        uint256 i = 0;
        while (true) {
            uint256 left = 2 * i + 1;
            if (left >= n) break;
            uint256 child = left;
            uint64 ck = h.keys[left];
            uint256 right = left + 1;
            if (right < n) {
                uint64 rk = h.keys[right];
                if (rk < ck) {
                    child = right;
                    ck = rk;
                }
            }
            if (ck >= lastKey) break;
            h.keys[i] = ck;
            h.ids[i] = h.ids[child];
            i = child;
        }
        h.keys[i] = lastKey;
        h.ids[i] = lastId;
    }
}
