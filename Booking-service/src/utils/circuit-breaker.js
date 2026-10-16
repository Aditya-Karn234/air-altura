/*
 * CircuitBreaker
 *
 * Stops calling a dependency that keeps failing, so requests fail fast (and the dependency gets
 * room to recover) instead of each one waiting for a timeout.
 *
 *   closed     calls go through; after `failureThreshold` failures in a row → open
 *   open       calls are refused at once with CircuitOpenError for `resetTimeoutMs`
 *   half-open  after that, one trial call goes through: success → closed, failure → open
 *
 * Only failures that say the dependency is unhealthy count (network errors, timeouts, 5xx);
 * a 4xx is a normal answer and resets the count. `isFailure` decides.
 */

class CircuitOpenError extends Error {
    constructor(name) {
        super(`${name} is unavailable (circuit open)`);
        this.name = 'CircuitOpenError';
    }
}

function defaultIsFailure(error) {
    const status = error.response?.status;
    return !status || status >= 500;
}

class CircuitBreaker {
    constructor({ name, failureThreshold = 5, resetTimeoutMs = 30000, isFailure = defaultIsFailure, onStateChange } = {}) {
        this.name = name;
        this.failureThreshold = failureThreshold;
        this.resetTimeoutMs = resetTimeoutMs;
        this.isFailure = isFailure;
        this.onStateChange = onStateChange || (() => {});
        this.state = 'closed';
        this.failures = 0;
        this.openedAt = 0;
        this.trialInFlight = false;
    }

    setState(state) {
        if (this.state === state) return;
        this.state = state;
        this.onStateChange(state, this);
    }

    async exec(fn) {
        if (this.state === 'open') {
            if (Date.now() - this.openedAt < this.resetTimeoutMs) throw new CircuitOpenError(this.name);
            this.setState('half-open');
        }
        if (this.state === 'half-open') {
            if (this.trialInFlight) throw new CircuitOpenError(this.name);
            this.trialInFlight = true;
        }

        try {
            const result = await fn();
            this.failures = 0;
            this.setState('closed');
            return result;
        } catch (error) {
            if (this.isFailure(error)) {
                this.failures += 1;
                if (this.state === 'half-open' || this.failures >= this.failureThreshold) {
                    this.openedAt = Date.now();
                    this.setState('open');
                }
            } else {
                this.failures = 0;
                this.setState('closed');
            }
            throw error;
        } finally {
            this.trialInFlight = false;
        }
    }
}

module.exports = { CircuitBreaker, CircuitOpenError };
