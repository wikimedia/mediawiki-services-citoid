'use strict';

const assert = require( '../../../utils/assert.js' );
const { Writable } = require( 'stream' );
const winston = require( 'winston' );
const { ecsErrors } = require( '../../../utils/ecsSchema.js' );
const { createLogger, childLogger, errForLog } = require( '../../../../lib/utils/logging.js' );
const sUtil = require( '../../../../lib/utils/util.js' );
const CitoidError = require( '../../../../lib/CitoidError.js' );
const CitoidRequest = require( '../../../../lib/CitoidRequest.js' );

function captureLogger( level ) {
	const logger = createLogger( 'citoid', { level } );
	const records = [];
	const stream = new Writable( {
		write( chunk, encoding, callback ) {
			records.push( JSON.parse( chunk ) );
			callback();
		}
	} );
	logger.clear().add( new winston.transports.Stream( { stream } ) );
	return { logger, records };
}

function flush() {
	return new Promise( ( resolve ) => {
		setImmediate( resolve );
	} );
}

function withoutTimestamp( record ) {
	const copy = Object.assign( {}, record );
	delete copy[ '@timestamp' ];
	return copy;
}

function assertEcs( records ) {
	for ( const record of records ) {
		assert.deepEqual( ecsErrors( record ), [], JSON.stringify( record ) );
	}
}

function makeRequest() {
	return {
		method: 'GET',
		originalUrl: '/mediawiki/https%3A%2F%2Fwww.example.org%2Farticle',
		params: { format: [ 'mediawiki' ], search: [ 'https://www.example.org/article' ] },
		headers: {
			'user-agent': 'VisualEditor-MediaWiki/1.45',
			'x-request-id': 'req-1',
			cookie: 'secret=1'
		},
		connection: { remoteAddress: '10.0.0.1', remotePort: 5555 }
	};
}

const incomingRequest = {
	http: {
		request: {
			id: 'req-1',
			method: 'GET',
			headers: {
				'user-agent': 'VisualEditor-MediaWiki/1.45',
				'x-request-id': 'req-1'
			}
		}
	},
	url: { original: '/mediawiki/https%3A%2F%2Fwww.example.org%2Farticle' },
	source: { ip: '10.0.0.1', port: 5555 }
};

describe( 'lib/utils/logging.js', () => {

	it( 'writes ECS base fields', async () => {
		const { logger, records } = captureLogger( 'info' );
		logger.log( 'info', 'hello' );
		await flush();
		assert.deepEqual( withoutTimestamp( records[ 0 ] ), {
			'ecs.version': '1.11.0',
			'log.level': 'info',
			message: 'hello',
			service: { name: 'citoid' }
		} );
		assertEcs( records );
	} );

	it( 'deep-merges child bindings with fields from the log call', async () => {
		const { logger, records } = captureLogger( 'info' );
		const child = childLogger( logger, { http: { request: { id: 'abc' } } } );
		child.log( 'info', { message: 'done', http: { response: { status_code: 200 } } } );
		await flush();
		assert.deepEqual( records[ 0 ].http, {
			request: { id: 'abc' },
			response: { status_code: 200 }
		} );
	} );

	it( 'does not let a service field from the log call replace the service name', async () => {
		const { logger, records } = captureLogger( 'info' );
		logger.log( 'info', 'hello', undefined, { service: { version: '1' } } );
		await flush();
		assert.deepEqual( records[ 0 ].service, { name: 'citoid', version: '1' } );
	} );

	it( 'drops records below the level before they reach the logger', async () => {
		const { logger, records } = captureLogger( 'info' );
		const written = [];
		const write = logger.write;
		logger.write = ( info ) => {
			written.push( info.level );
			return write.call( logger, info );
		};
		const child = childLogger( logger, { http: { request: { id: 'abc' } } } );
		child.log( 'trace', 'hidden' );
		child.log( 'debug', 'hidden' );
		child.log( 'info', 'shown' );
		await flush();
		assert.deepEqual( written, [ 'info' ] );
		assert.deepEqual( records.map( ( r ) => r.message ), [ 'shown' ] );
	} );

} );

describe( 'lib/utils/logging.js errors', () => {

	function makeError() {
		const err = new sUtil.HTTPError( { status: 404, type: 'not_found', detail: 'Remote server returned 404' } );
		err.body = { big: 'x' };
		err.headers = { 'content-type': 'text/html' };
		return err;
	}

	const ecsError = { type: 'HTTPError', code: 'not_found', message: 'Remote server returned 404' };

	const loggerCases = [
		[ 'logger', ( logger ) => logger ],
		[ 'child logger', ( logger ) => childLogger( logger, { http: { request: { id: 'req-1' } } } ) ]
	];

	for ( const [ loggerName, makeLogger ] of loggerCases ) {

		describe( loggerName, () => {

			let records;
			let log;

			beforeEach( () => {
				const capture = captureLogger( 'debug' );
				records = capture.records;
				log = makeLogger( capture.logger );
			} );

			afterEach( () => {
				assertEcs( records );
			} );

			async function logged( expected ) {
				await flush();
				const record = withoutTimestamp( records[ 0 ] );
				delete record.http;
				assert.deepEqual( record, Object.assign( {
					'ecs.version': '1.11.0',
					'log.level': 'warn',
					service: { name: 'citoid' }
				}, expected ) );
			}

			it( 'serializes an error passed after the message', async () => {
				log.log( 'warn', 'Zotero request failed', makeError() );
				await logged( { message: 'Zotero request failed', error: ecsError } );
			} );

			it( 'serializes a thrown string', async () => {
				log.log( 'warn', 'PubMed request failed', 'No records from PubMed API' );
				await logged( { message: 'PubMed request failed', error: { message: 'No records from PubMed API' } } );
			} );

			it( 'serializes a thrown plain object as the error', async () => {
				log.log( 'warn', 'Request failed', { reason: 'timeout' } );
				await logged( { message: 'Request failed', error: { type: 'Object', message: '{"reason":"timeout"}' } } );
			} );

			it( 'writes no error field for an undefined error', async () => {
				log.log( 'warn', 'Request failed', undefined );
				await logged( { message: 'Request failed' } );
			} );

			it( 'adds the fields passed after the error', async () => {
				log.log( 'warn', 'Zotero request failed', makeError(), { labels: { step: 'zotero' } } );
				await logged( { message: 'Zotero request failed', error: ecsError, labels: { step: 'zotero' } } );
			} );

			it( 'adds the fields passed after a thrown string', async () => {
				log.log( 'warn', 'PubMed request failed', 'No records', { labels: { step: 'pubmed' } } );
				await logged( { message: 'PubMed request failed', error: { message: 'No records' }, labels: { step: 'pubmed' } } );
			} );

			it( 'adds the fields when there is no error', async () => {
				log.log( 'warn', 'Request failed', undefined, { labels: { step: 'zotero' } } );
				await logged( { message: 'Request failed', labels: { step: 'zotero' } } );
			} );

			it( 'does not let the fields replace the message or the error', async () => {
				log.log( 'warn', 'Request failed', makeError(), { message: 'other', error: 'other' } );
				await logged( { message: 'Request failed', error: ecsError } );
			} );

			it( 'keeps the error when the message contains a format token', async () => {
				log.log( 'warn', 'Failed to scrape https://example.org/%cf%80', makeError() );
				await logged( { message: 'Failed to scrape https://example.org/%cf%80', error: ecsError } );
			} );

			it( 'keeps a message with a format token that ends with the error message', async () => {
				const err = new Error( 'timeout' );
				log.log( 'warn', 'Failed at https://example.org/%cf timeout', err );
				await logged( { message: 'Failed at https://example.org/%cf timeout', error: { type: 'Error', message: 'timeout' } } );
			} );

			it( 'serializes an error passed in place of the message', async () => {
				log.log( 'warn', makeError() );
				await logged( { message: 'Remote server returned 404', error: ecsError } );
			} );

			it( 'serializes an error in a record object', async () => {
				log.log( 'warn', { message: 'Request failed', error: makeError() } );
				await logged( { message: 'Request failed', error: ecsError } );
			} );

			it( 'keeps an error that is already serialized', async () => {
				log.log( 'warn', { message: 'Request failed', error: errForLog( makeError() ) } );
				await logged( { message: 'Request failed', error: ecsError } );
			} );

			it( 'keeps the stack trace of a 500 error', async () => {
				log.log( 'warn', 'Request failed', new sUtil.HTTPError( { status: 500, type: 'internal_error', detail: 'x' } ) );
				await flush();
				assert.deepEqual( typeof records[ 0 ].error.stack_trace, 'string' );
			} );

		} );

	}

} );

describe( 'lib/utils/util.js log records', () => {

	let records;
	let app;
	let req;

	beforeEach( () => {
		const capture = captureLogger( 'trace' );
		records = capture.records;
		app = {
			logger: capture.logger,
			conf: { log_header_whitelist: /^(?:user-agent|x-request-id)$/i }
		};
		req = makeRequest();
		sUtil.initAndLogRequest( req, app );
	} );

	afterEach( () => {
		assertEcs( records );
	} );

	it( 'logs the incoming request with event.action request', async () => {
		await flush();
		assert.deepEqual( withoutTimestamp( records[ 0 ] ), Object.assign( {
			'ecs.version': '1.11.0',
			'log.level': 'trace',
			message: 'Incoming request',
			service: { name: 'citoid' },
			event: { action: 'request' }
		}, incomingRequest ) );
	} );

	it( 'logs progress lines with only the request id', async () => {
		req.logger.log( 'debug', 'Looking for redirects' );
		await flush();
		assert.deepEqual( withoutTimestamp( records[ 1 ] ), {
			'ecs.version': '1.11.0',
			'log.level': 'debug',
			message: 'Looking for redirects',
			service: { name: 'citoid' },
			http: { request: { id: 'req-1' } }
		} );
	} );

	it( 'logs outgoing requests with event.action upstream_request', async () => {
		await req.issueRequest( { uri: 'http://127.0.0.1:1/never' } ).catch( () => {} );
		await flush();
		assert.deepEqual( withoutTimestamp( records[ 1 ] ), {
			'ecs.version': '1.11.0',
			'log.level': 'trace',
			message: 'Outgoing request',
			service: { name: 'citoid' },
			event: { action: 'upstream_request' },
			http: { request: { id: 'req-1', method: 'GET' } },
			url: { full: 'http://127.0.0.1:1/never', domain: '127.0.0.1' }
		} );
	} );

	it( 'logs upstream results with event.action upstream_response', async () => {
		const err = new sUtil.HTTPError( { status: 403, type: 'forbidden', detail: 'Remote server returned 403' } );
		err.body = { internalURI: 'https://www.example.org/article' };
		req.logger.upstreamResponse( 'warn', 'requestFromURL failed', { error: err } );
		await flush();
		assert.deepEqual( withoutTimestamp( records[ 1 ] ), {
			'ecs.version': '1.11.0',
			'log.level': 'warn',
			message: 'requestFromURL failed',
			service: { name: 'citoid' },
			event: { action: 'upstream_response' },
			http: { request: { id: 'req-1' }, response: { status_code: 403 } },
			url: { full: 'https://www.example.org/article', domain: 'www.example.org' },
			error: { type: 'HTTPError', code: 'forbidden', message: 'Remote server returned 403' }
		} );
	} );

	it( 'logs the archive url of an upstream result in labels', () => {
		const result = sUtil.upstreamResponseRecord( 'Scraped archived url', {
			status: 200,
			uri: 'https://www.example.org/article',
			archive: 'https://web.archive.org/web/2020/https://www.example.org/article'
		} );
		assert.deepEqual( result.labels, {
			archive_url: 'https://web.archive.org/web/2020/https://www.example.org/article'
		} );
	} );

	it( 'logs the final response with event.action response', async () => {
		app.metrics = { apiuseragent: { increment: () => {} } };
		app.citoid = { exporter: {} };
		req.startTime = Date.now();
		const cr = new CitoidRequest( req, app );
		cr.response.citations.push( { error: new CitoidError( null, 'Not found', 404 ) } );
		await cr.fillBody();
		await flush();
		const record = records[ records.length - 1 ];
		assert.deepEqual( record.event.action, 'response' );
		assert.deepEqual( Number.isInteger( record.event.duration ), true );
		delete record.event.start;
		delete record.event.end;
		delete record.event.duration;
		assert.deepEqual( withoutTimestamp( record ), {
			'ecs.version': '1.11.0',
			'log.level': 'info',
			message: 'Full response complete',
			service: { name: 'citoid' },
			event: { action: 'response' },
			http: Object.assign( {}, incomingRequest.http, { response: { status_code: 404 } } ),
			url: incomingRequest.url,
			source: incomingRequest.source,
			labels: { source_content_type: '' }
		} );
	} );

	it( 'logs errors from the error handler with event.action response', async () => {
		let handler;
		sUtil.setErrorHandler( { logger: app.logger, conf: app.conf, use: ( fn ) => {
			handler = fn;
		} } );
		const res = {
			status() {
				return this;
			},
			json() {}
		};
		handler( new TypeError( 'boom' ), Object.assign( makeRequest(), { url: '/fail', logger: req.logger } ), res );
		await flush();
		const record = records[ records.length - 1 ];
		assert.deepEqual( record.event, { action: 'response' } );
		assert.deepEqual( record.http.response, { status_code: 500 } );
		assert.deepEqual( record.url, incomingRequest.url );
		assert.deepEqual( record.error.type, 'HTTPError' );
		assert.deepEqual( record.error.message, 'boom' );
		assert.deepEqual( typeof record.error.stack_trace, 'string' );
	} );

} );

describe( 'lib/utils/logging.js errForLog', () => {

	it( 'keeps the stack trace only for 500 errors', () => {
		const err500 = new sUtil.HTTPError( { status: 500, type: 'internal_error', detail: 'x' } );
		const err404 = new sUtil.HTTPError( { status: 404, type: 'not_found', detail: 'x' } );
		assert.deepEqual( typeof errForLog( err500 ).stack_trace, 'string' );
		assert.deepEqual( errForLog( err404 ).stack_trace, undefined );
	} );

	it( 'converts non-string details and non-object errors to strings', () => {
		const err = new sUtil.HTTPError( { status: 502, detail: { nested: [ 1, 2 ] } } );
		assert.deepEqual( errForLog( err ).message, '{"nested":[1,2]}' );
		assert.deepEqual( errForLog( 'Invalid content type' ), { message: 'Invalid content type' } );
		assert.deepEqual( errForLog( undefined ), { message: 'undefined' } );
	} );

	it( 'serializes plain objects', () => {
		assert.deepEqual( errForLog( { reason: 'timeout' } ), {
			type: 'Object',
			message: '{"reason":"timeout"}'
		} );
	} );

	it( 'returns an ECS error object unchanged', () => {
		const ecsError = { type: 'HTTPError', code: 'not_found', message: 'x' };
		assert.deepEqual( errForLog( ecsError ), ecsError );
	} );

	it( 'serializes CitoidErrors', () => {
		assert.deepEqual( errForLog( new CitoidError( null, 'Not found', 404 ) ), {
			type: 'CitoidError',
			message: 'Not found'
		} );
	} );

} );

describe( 'test/utils/ecsSchema.js', () => {

	it( 'rejects records that do not match the WMF ECS template', () => {
		assert.deepEqual( ecsErrors( {
			'ecs.version': '1.11.0',
			request_time: 1.2,
			http: { response: { status_code: '404' } },
			labels: { count: 1 }
		} ), [
			'@timestamp: required',
			'request_time: no such field',
			'http.response.status_code: expected long, got "404"',
			'labels.count: expected keyword'
		] );
	} );

} );
