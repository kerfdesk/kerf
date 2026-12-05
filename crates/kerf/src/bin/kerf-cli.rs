//! Console build of the same program (`kerf.com` on Windows), for terminals and scripts.

fn main() -> std::process::ExitCode {
    kerf::start(kerf::Frontend::Console)
}
