'use strict';

const assert = require( '../../utils/assert.js' );
const PubMedService = require( '../../../lib/external-apis/PubMedService.js' );
const { HTTPError, upstreamResponseRecord } = require( '../../../lib/utils/util.js' );

describe( 'lib/external-apis/PubMedService.js', () => {

	let logged;
	let service;

	/**
	 * Builds a request stub whose issueRequest rejects or resolves as told.
	 *
	 * @param {Function} issueRequest stub for the outgoing request
	 * @return {Object} request stub
	 */
	function stubRequest( issueRequest ) {
		return {
			issueRequest,
			logger: {
				log: ( level, msg ) => logged.push( { level, msg } ),
				upstreamResponse: ( level, message, res ) => logged.push( {
					level,
					msg: upstreamResponseRecord( message, res )
				} )
			}
		};
	}

	beforeEach( () => {
		logged = [];
		service = new PubMedService( { conf: { mailto: 'test@example.com' } } );
	} );

	it( 'passes the error and URL to the logger when the request fails', () => {
		const error = new HTTPError( {
			status: 429,
			type: 'http_error',
			title: 'HTTP 429'
		} );
		const request = stubRequest( () => Promise.reject( error ) );

		return assert.fails( service.convert( 'PMC3605911', request ), ( err ) => {
			assert.deepEqual( err.message, 'PubMed request failed for ids: PMC3605911' );
			const warning = logged.find( ( entry ) => entry.level === 'warn' );
			assert.ok( warning, 'logs a warning' );
			assert.deepEqual( warning.msg.message, 'PubMed request failed for ids: PMC3605911' );
			assert.deepEqual( warning.msg.error.code, 'http_error' );
			assert.deepEqual( warning.msg.http.response.status_code, 429 );
			assert.ok( warning.msg.url.full, 'passes the request URL' );
		} );
	} );

	it( 'keeps the message when the API reports a bad status', () => {
		const request = stubRequest( () => Promise.resolve( {
			status: 200,
			body: { status: 'error' }
		} ) );

		return assert.fails( service.convert( 'PMC3605911', request ), ( err ) => {
			assert.deepEqual( err.message, 'Unexpected status from PubMed API: error' );
			const warnings = logged.filter( ( entry ) => entry.level === 'warn' );
			assert.deepEqual( warnings.length, 1, 'logs the warning once' );
		} );
	} );

	it( 'keeps the message when the API returns no records', () => {
		const request = stubRequest( () => Promise.resolve( {
			status: 200,
			body: { status: 'ok', records: [] }
		} ) );

		return assert.fails( service.convert( 'PMC3605911', request ), ( err ) => {
			assert.deepEqual( err.message, 'No records from PubMed API' );
		} );
	} );

	it( 'returns the body when the API answers', () => {
		const body = { status: 'ok', records: [ { pmcid: 'PMC3605911' } ] };
		const request = stubRequest( () => Promise.resolve( { status: 200, body } ) );

		return service.convert( 'PMC3605911', request ).then( ( result ) => {
			assert.deepEqual( result, body );
			assert.deepEqual(
				logged.filter( ( entry ) => entry.level === 'warn' ).length,
				0,
				'logs no warning'
			);
		} );
	} );

} );
