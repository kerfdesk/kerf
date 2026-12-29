// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Two of 240,000 further random histories of a copy (seeds 7,000,001 on) that end wrong, with
//! nothing harsh of the exchange in them. Both come alone too.

use super::*;

fn history(seed: u64) {
    let mut seen = Seen::default();
    let mut core = desk_with_book(&[]);
    let mut world = world(seed, &mut seen, &mut core);
    for _ in 0..STEPS {
        world.step();
    }
    world.settle();
}

/// The follower holds 2.5 short, and the desk has counted all of it from the fills. Those fills are
/// of one millisecond and pass through zero twice, so their order cannot be told, and the last state
/// is of a node that is behind: 0.5 short. The leader closes all; 0.5 is closed.
#[test]
#[ignore = "red: a state of a node that is behind is believed when the order of the fills cannot be told, and 2 of a close of 2.5 are never sent"]
fn a_whole_close_is_whole_though_the_order_of_the_fills_cannot_be_told() {
    history(7_179_453);
}

/// The fills of both copies are still to come when the leader of one closes: 1.5 is its copy, and
/// the close takes 0.25 of the copy of the other leader with it.
#[test]
#[ignore = "red: a close of 1.75 is sent for a copy of 1.5, the rest belongs to the copy of another leader"]
fn a_close_of_one_copy_takes_nothing_of_the_other() {
    history(7_171_685);
}
