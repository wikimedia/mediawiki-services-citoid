'use strict';

const express = require( 'express' );
const { v1: uuidv1 } = require( 'uuid' );
const iconv = require( 'iconv-lite' );
const contentType = require( 'content-type' );
const { childLogger, errForLog } = require( './logging' );

const defaultRequestTimeout = 60 * 1000; // 60s for outgoing requests
// Backoff arbitrarily longer than crossRef 'polite' level requirement (1s)
const backoff = 1024;
// Longest server-requested retry-after we're willing to honor
const maxRetryAfter = 5000;
const timeoutErrorCodes = [
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_BODY_TIMEOUT'
];
// Avoid downloading huge amounts of data into memory
const DEFAULT_MAX_BODY_SIZE = 20 * 1024 * 1024; // 20MB

/**
 * Error instance wrapping HTTP error responses
 */
class HTTPError extends Error {

	constructor( response ) {
		super();
		Error.captureStackTrace( this, HTTPError );

		if ( response.constructor !== Object ) {
			// just assume this is just the error message
			response = {
				status: 500,
				type: 'internal_error',
				title: 'InternalError',
				detail: response
			};
		}

		this.name = this.constructor.name;
		this.message = `${ response.status }`;
		if ( response.type ) {
			this.message += `: ${ response.type }`;
		}

		Object.assign( this, response );
	}
}

/**
 * Generates an object suitable for logging out of a request object
 *
 * @param {!Request} req the request
 * @param {?RegExp} whitelistRE the RegExp used to filter headers
 * @return {!Object} an object containing the key components of the request
 */
function reqForLog( req, whitelistRE ) {

	const headers = {};
	if ( req.headers && whitelistRE ) {
		Object.keys( req.headers ).forEach( ( hdr ) => {
			if ( whitelistRE.test( hdr ) ) {
				headers[ hdr ] = req.headers[ hdr ];
			}
		} );
	}

	return {
		http: {
			request: {
				id: req.headers[ 'x-request-id' ],
				method: req.method,
				headers
			}
		},
		url: { original: req.originalUrl },
		source: {
			ip: req.connection.remoteAddress,
			port: req.connection.remotePort
		}
	};

}

/**
 * serializes an uri in a form suitable for logging.
 *
 * @param {string} uri in string form to serialize
 * @return {!Object} the serialized version of the uri
 */
function uriForLog( uri ) {
	const serializedURI = {
		uri: null,
		hostname: null
	};

	if ( !uri || typeof uri !== 'string' ) {
		return serializedURI;
	}

	serializedURI.uri = uri;
	const parsedUri = getURLObjectFromString( uri );
	if ( parsedUri ) {
		serializedURI.hostname = parsedUri.hostname;
	}

	return serializedURI;
}

/**
 * Converts a serialized uri into an ECS url object.
 *
 * @param {!Object} uri uri serialized by uriForLog
 * @return {!Object} the ECS url object
 */
function urlForLog( uri ) {
	const url = { full: uri.uri };
	if ( uri.hostname ) {
		url.domain = uri.hostname;
	}
	return url;
}

/**
 * Makes the log record for the result of an outgoing request.
 * Since these are HTTP errors from other sites, we don't need the stack trace.
 *
 * @param {string} message log message
 * @param {Object} [res] result of the outgoing request
 * @param {string} [res.uri] requested URL. If not given, the URL comes from
 *  error.body.internalURI.
 * @param {number} [res.status] HTTP status code. The status of res.error
 *  replaces it.
 * @param {Error} [res.error] error of the request
 * @param {string} [res.archive] Wayback Machine URL, logged as labels.archive_url
 * @return {!Object} ECS log record
 */
function upstreamResponseRecord( message, res ) {
	const ret = { message, event: { action: 'upstream_response' } };
	if ( !res ) {
		return ret;
	}
	let status;
	let uri;
	if ( res.status && typeof res.status === 'number' ) {
		status = res.status;
	}

	// Don't include full error to avoid logging json from error.msg
	if ( res.error && res.error instanceof Error ) {
		const error = errForLog( res.error );
		delete error.stack_trace;
		ret.error = error;
		status = res.error.status;
		if ( res.error.body && res.error.body.internalURI ) {
			uri = uriForLog( res.error.body.internalURI );
		}
	}
	if ( res.uri ) {
		uri = uriForLog( res.uri );
	}

	if ( uri && uri.uri ) {
		ret.url = urlForLog( uri );
	}
	const statusCode = Number.parseInt( status, 10 );
	if ( statusCode ) {
		ret.http = { response: { status_code: statusCode } };
	}
	// Log archived urls
	if ( res.archive && typeof res.archive === 'string' ) {
		ret.labels = { archive_url: res.archive };
	}
	return ret;
}

/**
 * Makes the log record for the incoming request.
 *
 * @param {!Request} req the incoming request
 * @param {?RegExp} whitelistRE the RegExp used to filter headers
 * @return {!Object} ECS log record
 */
function incomingRequestRecord( req, whitelistRE ) {
	const record = reqForLog( req, whitelistRE );
	record.message = 'Incoming request';
	record.event = { action: 'request' };
	return record;
}

/**
 * Makes the log record for the response that citoid sends.
 *
 * @param {!Object} cReq CitoidRequest that is complete
 * @param {string} message log message
 * @return {!Object} ECS log record
 */
function responseRecord( cReq, message ) {
	const record = reqForLog( cReq.request, cReq.conf.log_header_whitelist );
	record.message = message;
	record.event = Object.assign( { action: 'response' }, cReq.event );
	record.http.response = { status_code: cReq.response.responseCode };
	// To evaluate PDF cases, see T429677 & T431970
	record.labels = { source_content_type: cReq.response.sourceContentType || '' };
	return record;
}

/**
 * Makes the log record for an error response from the error handler.
 *
 * @param {!Request} req the incoming request
 * @param {!HTTPError} errObj the error that citoid sends
 * @param {?RegExp} whitelistRE the RegExp used to filter headers
 * @return {!Object} ECS log record
 */
function errorResponseRecord( req, errObj, whitelistRE ) {
	const record = reqForLog( req, whitelistRE );
	record.message = `${ errObj.status } ${ errObj.title || errObj.type }`;
	record.event = { action: 'response' };
	record.error = errForLog( errObj );
	record.http.response = { status_code: Number.parseInt( errObj.status, 10 ) };
	return record;
}

/**
 * Wraps all of the given router's handler functions with
 * promised try blocks so as to allow catching all errors,
 * regardless of whether a handler returns/uses promises
 * or not.
 *
 * @param {!Object} route the object containing the router and path to bind it to
 * @param {!Application} app the application object
 */
function wrapRouteHandlers( route, app ) {

	route.router.stack.forEach( ( routerLayer ) => {
		const path = ( route.path + routerLayer.route.path.slice( 1 ) )
			.replace( /\/:/g, '/--' )
			.replace( /^\//, '' )
			.replace( /[/?]+$/, '' );
		routerLayer.route.stack.forEach( ( layer ) => {
			const origHandler = layer.handle;
			const metric = app.metrics.makeMetric( {
				type: 'Histogram',
				name: 'router',
				prometheus: {
					name: 'citoid_router_request_duration_seconds',
					help: 'request duration handled by router in seconds',
					staticLabels: app.metrics.getServiceLabel(),
					buckets: [ 0.01, 0.05, 0.1, 0.3, 1, 30, 120 ]
				},
				labels: {
					names: [ 'path', 'method', 'status', 'input' ],
					omitLabelNames: true
				}
			} );
			layer.handle = ( req, res, next ) => {
				const startTime = Date.now();
				req.startTime = startTime;
				Promise.resolve().then( () => origHandler( req, res, next ) )
					.catch( next )
					.finally( () => {
						let statusCode = parseInt( res.statusCode, 10 ) || 500;
						if ( statusCode < 100 || statusCode > 599 ) {
							statusCode = 500;
						}
						metric.endTiming( startTime, [ path || 'root', req.method, statusCode, req.inputType || 'none' ] );
					} );
			};
		} );
	} );

}

/**
 * Generates an error handler for the given applications and installs it.
 *
 * @param {!Application} app the application object to add the handler to
 */
function setErrorHandler( app ) {

	app.use( ( err, req, res, next ) => {
		let errObj;
		// ensure this is an HTTPError object
		if ( err.constructor === HTTPError ) {
			errObj = err;
		} else if ( err instanceof Error ) {
			if ( err.constructor.name === 'HTTPError' ) {
				const o = { status: err.status };
				if ( err.body && err.body.constructor === Object ) {
					Object.keys( err.body ).forEach( ( key ) => {
						o[ key ] = err.body[ key ];
					} );
				} else {
					o.detail = err.body;
				}
				o.message = err.message;
				errObj = new HTTPError( o );
			} else {
				// this is a standard error, convert it
				errObj = new HTTPError( {
					status: 500,
					type: 'internal_error',
					title: err.name,
					detail: err.detail || err.message,
					stack: err.stack
				} );
			}
		} else if ( err.constructor === Object ) {
			// this is a regular object, suppose it's a response
			errObj = new HTTPError( err );
		} else {
			// just assume this is just the error message
			errObj = new HTTPError( {
				status: 500,
				type: 'internal_error',
				title: 'InternalError',
				detail: err
			} );
		}
		// ensure some important error fields are present
		errObj.status = errObj.status || 500;
		errObj.type = errObj.type || 'internal_error';
		// add the offending URI and method as well
		errObj.method = errObj.method || req.method;
		errObj.uri = errObj.uri || req.url;
		// some set 'message' or 'description' instead of 'detail'
		errObj.detail = errObj.detail || errObj.message || errObj.description || '';
		// adjust the log level based on the status code
		let level = 'error';
		if ( Number.parseInt( errObj.status, 10 ) < 400 ) {
			level = 'trace';
		} else if ( Number.parseInt( errObj.status, 10 ) < 500 ) {
			level = 'info';
		}
		// log the error
		( req.logger || app.logger ).log( level,
			errorResponseRecord( req, errObj, app.conf.log_header_whitelist ) );
		// let through only non-sensitive info
		const respBody = {
			status: errObj.status,
			type: errObj.type,
			title: errObj.title,
			detail: errObj.detail,
			method: errObj.method,
			uri: errObj.uri
		};
		res.status( errObj.status ).json( respBody );
	} );

}

/**
 * Creates a new router with some default options.
 *
 * @param {?Object} [opts] additional options to pass to express.Router()
 * @return {!Router} a new router object
 */
function createRouter( opts ) {

	const options = {
		mergeParams: true
	};

	if ( opts && opts.constructor === Object ) {
		Object.assign( options, opts );
	}

	return new express.Router( options );

}

/**
 * Delay in ms before retrying a rate limited (429) request.
 *
 * Honors the retry-after header (seconds) if the server sends one,
 * plus jitter; falls back to backoff otherwise. Returns null when
 * the server asks for a longer wait than maxRetryAfter.
 *
 * @param {Object} err HTTPError from issueRequest
 * @return {?number} delay in ms, or null to not retry
 */
function retryDelay( err ) {
	const retryAfter = parseInt( err.headers && err.headers[ 'retry-after' ], 10 );
	let base = backoff;
	if ( retryAfter >= 0 ) {
		if ( retryAfter * 1000 > maxRetryAfter ) {
			return null;
		}
		base = retryAfter * 1000;
	}
	// jitter to avoid colliding if there are multiple pods
	return base + Math.floor( Math.random() * Math.min( base, backoff ) );
}

/**
 * Makes an HTTP request using fetch.
 *
 * @param {!Object|!string} request request library object or an URL
 * @param {number} [sizeLimit] limit to cap download body size, defaults to DEFAULT_MAX_BODY_SIZE
 * @return {Promise<Object>} Promise resolves to response object
 */
function issueRequest( request, sizeLimit = DEFAULT_MAX_BODY_SIZE ) {
	// Normalise request
	if ( !( request.constructor === Object ) && typeof request === 'string' ) {
		request = { uri: request };
	}
	if ( request.url ) {
		request.uri = request.url;
		delete request.url;
	}

	if ( !( request.constructor === Object ) || !request.uri ) {
		return Promise.reject( new HTTPError( {
			status: 500,
			type: 'internal_error',
			title: 'No request to issue',
			detail: 'No request has been specified'
		} ) );
	}

	request.method = request.method || 'get';
	request.headers = request.headers || {};

	// Add cookies from cookie jar
	if ( request.jar ) {
		const cookieString = request.jar.getCookieStringSync( request.uri );
		if ( cookieString ) {
			request.headers.cookie = cookieString;
		}
	}

	// Build URL with query string parameters if provided
	let url = request.uri;
	if ( request.qs ) {
		const urlObj = new URL( request.uri );
		// Handle qsStringifyOptions.encode setting
		const shouldEncode = !(
			request.qsStringifyOptions && request.qsStringifyOptions.encode === false
		);
		Object.entries( request.qs ).forEach( ( [ key, value ] ) => {
			if ( shouldEncode ) {
				urlObj.searchParams.append( key, value );
			} else {
				// Manually append without encoding (for mailto param etc)
				const separator = urlObj.search ? '&' : '?';
				urlObj.search += `${ separator }${ key }=${ value }`;
			}
		} );
		url = urlObj.toString();
	}

	const timeout = ( request.timeout === undefined ) ? defaultRequestTimeout : request.timeout;

	const attempt = () => Promise.resolve( fetch( url, {
		method: request.method,
		headers: request.headers,
		body: request.body,
		redirect: request.followRedirect === false ? 'manual' : 'follow',
		signal: AbortSignal.timeout( timeout )
	} ) ).then( async ( res ) => {
		const headers = Object.fromEntries( res.headers.entries() );

		// Store Set-Cookie headers in jar if provided
		if ( request.jar && res.headers.getSetCookie ) {
			const setCookies = res.headers.getSetCookie();
			for ( const cookie of setCookies ) {
				try {
					request.jar.setCookieSync( cookie, request.uri );
				} catch {
					// Ignore invalid cookies
				}
			}
		}

		if ( request.skipBody ) {
			await res.body?.cancel();
		}

		const size = parseInt( headers[ 'content-length' ] || 0, 10 );
		if ( !request.skipBody && size > sizeLimit ) {
			return Promise.reject( new HTTPError( {
				status: 413, // 413 Content Too Large
				type: 'http_error',
				title: 'HTTP 413',
				detail: `Content exceeds size limit. Content-length was ${ size }`
			} ) );
		}

		// For redirect responses with manual redirect mode, return immediately
		if ( request.followRedirect === false && res.status >= 300 && res.status < 400 ) {
			return {
				status: res.status,
				headers: headers,
				body: ''
			};
		}

		// Only treat 4xx and 5xx as errors
		if ( res.status >= 400 ) {
			throw new HTTPError( {
				status: res.status,
				type: 'http_error',
				title: `HTTP ${ res.status }`,
				headers: headers,
				body: {
					internalMethod: request.method,
					internalURI: request.uri
				}
			} );
		}

		if ( request.skipBody ) {
			return {
				status: res.status,
				headers: headers,
				body: ''
			};
		}

		// Read response in chunks to enforce size limit
		const chunks = [];
		let totalSize = 0;
		if ( res.body ) {
			const streamReader = res.body.getReader();
			try {
				while ( true ) {
					const { done: streamEnded, value } = await streamReader.read();
					if ( streamEnded ) {
						break;
					}
					if ( totalSize + value.byteLength > sizeLimit ) {
						await streamReader.cancel().catch( () => {} );
						return Promise.reject( new HTTPError( {
							status: 413, // 413 Content Too Large
							type: 'http_error',
							title: 'HTTP 413',
							detail: `Content exceeds size limit and request contained wrong size header. Aborted reading at ${ totalSize + value.byteLength } bytes`
						} ) );
					}
					chunks.push( value );
					totalSize += value.byteLength;
				}
			} finally {
				streamReader.releaseLock();
			}
		}

		const buffer = Buffer.concat( chunks, totalSize );
		const header = headers[ 'content-type' ] || '';

		// If encoding is null, return raw Buffer
		// (for callers that handle decoding themselves)
		if ( request.encoding === null ) {
			return {
				status: res.status,
				headers: headers,
				body: buffer
			};
		}

		const charset = getCharsetFromResponse( header ) || 'utf-8';

		// Decode body using the detected charset
		let bodyText = iconv.encodingExists( charset ) ?
			iconv.decode( buffer, charset ) :
			buffer.toString( 'utf8' );

		// Try to parse body as JSON if content-type indicates JSON
		if ( header.includes( 'application/json' ) ) {
			try {
				bodyText = JSON.parse( bodyText );
			} catch {
				// Body is not valid JSON despite content-type, use as string
			}
		}

		return {
			status: res.status,
			headers: headers,
			body: bodyText
		};
	} ).catch( ( err ) => {
		if ( err.name === 'TimeoutError' ) {
			throw new HTTPError( {
				status: 504,
				type: 'http_error',
				title: 'HTTP 504',
				detail: `Request timed out after ${ timeout } ms`,
				body: {
					internalMethod: request.method,
					internalURI: request.uri
				}
			} );
		}
		// Convert fetch failures to HTTPError with appropriate status
		const cause = ( err.name === 'TypeError' && err.message === 'fetch failed' && err.cause ) ?
			err.cause : ( err.code ? err : null );
		if ( cause ) {
			const status = timeoutErrorCodes.includes( cause.code ) ? 504 : 502;
			throw new HTTPError( {
				status: status,
				type: 'http_error',
				title: `HTTP ${ status }`,
				detail: cause.message,
				body: {
					internalMethod: request.method,
					internalURI: request.uri
				}
			} );
		}
		throw err;
	} );

	return attempt().catch( ( err ) => {
		const delay = ( err && err.status === 429 ) ? retryDelay( err ) : null;
		if ( delay === null ) {
			throw err;
		}
		return new Promise( ( resolve ) => {
			setTimeout( resolve, delay );
		} ).then( attempt );
	} );
}

/**
 * Adds logger to the request and logs it.
 *
 * @param {!*} req request object
 * @param {!Application} app application object
 */
function initAndLogRequest( req, app ) {
	req.headers = req.headers || {};
	req.headers[ 'x-request-id' ] = req.headers[ 'x-request-id' ] || uuidv1();
	req.logger = childLogger( app.logger, { http: { request: { id: req.headers[ 'x-request-id' ] } } } );
	req.logger.upstreamResponse = ( level, message, res ) => req.logger.log( level,
		upstreamResponseRecord( message, res ) );
	req.context = { reqId: req.headers[ 'x-request-id' ] };
	req.issueRequest = ( request ) => {
		// Normalise
		if ( !( request.constructor === Object ) && typeof request === 'string' ) {
			request = { uri: request };
		}

		if ( request.url ) {
			request.uri = request.url;
			delete request.url;
		}
		// Reject malformed requests
		if ( !( request.constructor === Object ) || !request.uri ) {
			return Promise.reject( new HTTPError( {
				status: 500,
				type: 'internal_error',
				title: 'No request to issue',
				detail: 'No request has been specified'
			} ) );
		}

		// Pass through additional headers
		request.headers = Object.assign( {}, request.headers, {
			'accept-language': req.headers[ 'accept-language' ],
			'user-agent': app.conf.user_agent,
			'x-request-id': req.context.reqId
		} );
		req.logger.log( 'trace', {
			message: 'Outgoing request',
			event: { action: 'upstream_request' },
			http: { request: { method: ( request.method || 'get' ).toUpperCase() } },
			url: urlForLog( uriForLog( request.uri ) )
		} );
		return issueRequest( request );
	};
	req.logger.log( 'trace', incomingRequestRecord( req, app.conf.log_header_whitelist ) );
}

/**
 * @param {Object|string} response response object or content-type header string
 * @return {Object|undefined} parsed content-type if found otherwise undefined
 */
function parseContentType( response ) {
	const header = typeof response === 'string' ?
		response :
		response && response.headers && response.headers[ 'content-type' ];
	if ( typeof header === 'string' ) {
		const ct = contentType.parse( header );
		if ( contentType.isTypeValid( ct.type ) ) {
			return ct;
		}
	}
}

/**
 * @param {Object|string} response response object or content-type header string
 * @return {string|undefined} content-type if found otherwise undefined
 */
function getContentTypeFromResponse( response ) {
	const ct = parseContentType( response );
	return ct && ct.type;
}

/**
 * @param {Object|string} response response object or content-type header string
 * @return {string|undefined} charset if found otherwise undefined
 */
function getCharsetFromResponse( response ) {
	const ct = parseContentType( response );
	return ct && ct.parameters.charset;
}

/**
 * @param {string} [rawURL]
 * @return {URL|undefined}
 */
function getURLObjectFromString( rawURL ) {
	if ( typeof rawURL !== 'string' || rawURL.trim() === '' ) {
		return;
	}
	try {
		return new URL( rawURL );
	} catch {
		try {
			return new URL( `https://${ rawURL }` );
		} catch {}
	}
}

module.exports = {
	HTTPError,
	responseRecord,
	upstreamResponseRecord,
	uriForLog,
	issueRequest,
	initAndLogRequest,
	wrapRouteHandlers,
	setErrorHandler,
	router: createRouter,
	getContentTypeFromResponse,
	getCharsetFromResponse,
	getURLObjectFromString
};
