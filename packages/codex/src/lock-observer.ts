// Neither a cold read nor the presence of a lock file proves ownership.
export function external(denied=false){return denied?'external_locked':'external_unknown'}
