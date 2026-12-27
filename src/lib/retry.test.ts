import { expect } from 'chai';
import { LiebherrApiError, LiebherrNetworkError, LiebherrResponseError } from './homeApiClient';
import { calculateRetryDelay } from './retry';

describe('retry delay', () => {
	const baseDelay = 60_000;

	it('respects Retry-After for rate limiting', () => {
		expect(calculateRetryDelay(baseDelay, 1, new LiebherrApiError('rate limited', 429, 180_000))).to.equal(180_000);
	});

	it('backs off authentication failures for at least five minutes', () => {
		expect(calculateRetryDelay(baseDelay, 1, new LiebherrApiError('unauthorized', 401))).to.equal(300_000);
		expect(calculateRetryDelay(baseDelay, 1, new LiebherrApiError('forbidden', 403))).to.equal(300_000);
	});

	it('uses capped exponential backoff for network and temporary server failures', () => {
		expect(calculateRetryDelay(baseDelay, 1, new LiebherrNetworkError())).to.equal(30_000);
		expect(calculateRetryDelay(baseDelay, 2, new LiebherrApiError('unavailable', 503))).to.equal(60_000);
		expect(calculateRetryDelay(baseDelay, 10, new LiebherrApiError('server error', 500))).to.equal(900_000);
	});

	it('keeps the configured interval for non-transient and malformed responses', () => {
		expect(calculateRetryDelay(baseDelay, 2, new LiebherrApiError('not found', 404))).to.equal(baseDelay);
		expect(calculateRetryDelay(baseDelay, 2, new LiebherrApiError('precondition', 412))).to.equal(baseDelay);
		expect(calculateRetryDelay(baseDelay, 2, new LiebherrResponseError('malformed'))).to.equal(baseDelay);
	});

	it('retries transient polling failures promptly even with a long polling interval', () => {
		for (const error of [
			new LiebherrNetworkError(),
			new LiebherrApiError('unavailable', 503),
			new LiebherrApiError('server error', 500),
		]) {
			const delays = [1, 2, 3, 4, 5, 6, 100].map(failures => calculateRetryDelay(300_000, failures, error));
			expect(delays).to.deep.equal([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
			expect(calculateRetryDelay(86_400_000, 1, error)).to.equal(30_000);
		}
	});

	it('preserves faster initial retries for realtime streams', () => {
		expect(calculateRetryDelay(5_000, 1, new LiebherrNetworkError())).to.equal(5_000);
		expect(calculateRetryDelay(5_000, 2, new LiebherrNetworkError())).to.equal(10_000);
		expect(calculateRetryDelay(5_000, 100, new LiebherrNetworkError())).to.equal(900_000);
	});
});
