/// Events Layer
///
/// Independent event definition layer, providing:
/// - EventEmitter trait (event sending interface)
/// - Various event type definitions
/// - Event abstraction independent of platforms
pub mod emitter;
pub mod types;

pub use emitter::EventEmitter;
pub use types::*;
