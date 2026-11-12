'use strict';

const assert = require( '../../utils/assert.js' );
const logStream = require( '../../utils/logStream.js' );
const Server = require( '../../utils/server.js' );
const nock = require( 'nock' );

describe( 'Uses DOI fallback on unsupported content type', () => {

	const testDoi = '10.1146/annurev.py.19.090181.001123';
	const testUrl = `https://www.annualreviews.org/content/journals/${ testDoi }`;

	afterEach( () => {
		nock.cleanAll();
	} );

	function nockCrossrefSuccess() {
		return nock( 'https://api.crossref.org' )
			.get( `/works/${ encodeURIComponent( testDoi ) }` )
			.query( true )
			.reply( 200, {
				status: 'ok',
				message: {
					DOI: testDoi,
					title: [ 'Effects of Reduced Tillage' ],
					type: 'journal-article',
					URL: `https://doi.org/${ testDoi }`
				}
			} );
	}

	function nockDoiFallback( contentType ) {
		nock( 'https://www.annualreviews.org' )
			.get( `/content/journals/${ testDoi }` )
			.reply( 200, undefined, { 'Content-Type': contentType } );

		nock( 'https://doi.org' )
			.get( `/${ testDoi }` )
			.reply( 302, undefined, { Location: 'https://www.annualreviews.org/doi/' + testDoi } );

		nock( 'https://www.annualreviews.org' )
			.get( '/doi/' + testDoi )
			.reply( 404 );

		return nockCrossrefSuccess();
	}

	describe( 'wayback disabled', () => {

		const server = new Server();

		before( () => server.start( { wayback: false, zotero: false } ) );

		after( () => server.stop() );

		it( 'falls back to DOI when content type is unsupported', () => {
			nockDoiFallback( 'text/x-python' );
			return server.query( testUrl, 'mediawiki' ).then( ( res ) => {
				assert.status( res, 200 );
				assert.deepEqual( res.body[ 0 ].DOI, testDoi, 'Incorrect DOI' );
				assert.isInArray( res.body[ 0 ].source, 'Crossref', 'Expected Crossref source' );
			} );
		} );

	} );

	describe( 'DOI lookup/fallback when pdf support is active and URL returns PDF', () => {

		const server = new Server();
		let logs;

		before( () => {
			logs = logStream();
			server.originalConfig.conf.logging = {
				level: 'info',
				streams: [ { stream: logs } ]
			};
			return server.start( { wayback: false, zotero: false } );
		} );

		after( () => server.stop() );

		it( 'falls back to Crossref when DOI resolution fails', () => {
			nockDoiFallback( 'application/pdf' );
			return server.query( testUrl, 'mediawiki', 'en', { 'pdf-support': true } ).then( ( res ) => {
				assert.status( res, 200 );
				assert.deepEqual( res.body[ 0 ].DOI, testDoi, 'Incorrect DOI' );
				assert.isInArray( res.body[ 0 ].source, 'Crossref', 'Expected Crossref source' );
			} );
		} );

		it( 'uses the resolved HTML DOI page when it can be scraped', () => {
			const log = logs.slice();
			const sourceScope = nock( 'https://www.annualreviews.org' )
				.get( `/content/journals/${ testDoi }` )
				.reply( 200, undefined, { 'Content-Type': 'application/pdf' } );
			const doiScope = nock( 'https://doi.org' )
				.get( `/${ testDoi }` )
				.reply( 302, undefined, { Location: 'https://www.annualreviews.org/doi/' + testDoi } );
			const articleScope = nock( 'https://www.annualreviews.org' )
				.get( '/doi/' + testDoi )
				.reply( 200, undefined, { 'Content-Type': 'text/html' } )
				.get( '/doi/' + testDoi )
				.reply( 200, '<!DOCTYPE html><html><head><title>Test Article</title></head></html>',
					{ 'Content-Type': 'text/html' } );
			const crossrefScope = nock( 'https://api.crossref.org' )
				.get( `/works/${ encodeURIComponent( testDoi ) }` )
				.query( true )
				.reply( 404 );

			return server.query( testUrl, 'mediawiki', 'en', { 'pdf-support': true } ).then( ( res ) => {
				log.halt();
				assert.status( res, 200 );
				assert.strictEqual( res.body[ 0 ].title, 'Test Article' );
				assert.strictEqual( res.body[ 0 ].url, `https://www.annualreviews.org/doi/${ testDoi }` );
				assert.isNotInArray( res.body[ 0 ].source, 'Crossref', 'Crossref should not be used' );
				sourceScope.done();
				doiScope.done();
				articleScope.done();
				crossrefScope.done();
				const requestLog = log.get().map( JSON.parse )
					.find( ( entry ) => entry.msg === 'Full response complete, sending: ' );
				assert.strictEqual( requestLog.cr.sourceContentType, 'application/pdf' );
			} );
		} );

		it( 'falls back to Crossref when the DOI resolves to a PDF', () => {
			const sourceScope = nock( 'https://www.annualreviews.org' )
				.get( `/content/journals/${ testDoi }` )
				.reply( 200, undefined, { 'Content-Type': 'application/pdf' } );
			const doiScope = nock( 'https://doi.org' )
				.get( `/${ testDoi }` )
				.reply( 302, undefined, { Location: 'https://www.annualreviews.org/doi/article.pdf' } );
			const pdfScope = nock( 'https://www.annualreviews.org' )
				.get( '/doi/article.pdf' )
				.reply( 200, undefined, { 'Content-Type': 'application/pdf' } );
			const crossrefScope = nockCrossrefSuccess();

			return server.query( testUrl, 'mediawiki', 'en', { 'pdf-support': true } ).then( ( res ) => {
				assert.status( res, 200 );
				assert.deepEqual( res.body[ 0 ].DOI, testDoi, 'Incorrect DOI' );
				assert.isInArray( res.body[ 0 ].source, 'Crossref', 'Expected Crossref source' );
				sourceScope.done();
				doiScope.done();
				pdfScope.done();
				crossrefScope.done();
			} );
		} );

	} );

	describe( 'zotero enabled', () => {

		const server = new Server();

		before( () => server.start( { zotero: true, zoteroPort: 1969, wayback: false } ) );

		after( () => server.stop() );

		it( 'falls back to DOI when Zotero returns 415', () => {
			nockDoiFallback( 'text/x-python' );

			nock( 'http://127.0.0.1:1969' )
				.post( '/search' )
				.reply( 501 );

			return server.query( testUrl ).then( ( res ) => {
				assert.status( res, 200 );
				assert.deepEqual( res.body[ 0 ].DOI, testDoi, 'Incorrect DOI' );
				assert.isInArray( res.body[ 0 ].source, 'Crossref', 'Expected Crossref source' );
			} );
		} );

		it( 'uses Zotero metadata for a PDF URL containing a DOI', () => {
			const sourceScope = nock( 'https://www.annualreviews.org' )
				.get( `/content/journals/${ testDoi }` )
				.reply( 200, undefined, { 'Content-Type': 'application/pdf' } );
			const zoteroScope = nock( 'http://127.0.0.1:1969' )
				.post( '/search', testDoi )
				.reply( 200, [ {
					itemType: 'journalArticle',
					title: 'Zotero Article',
					DOI: testDoi,
					url: testUrl
				} ] );

			return server.query( testUrl, 'mediawiki', 'en', { 'pdf-support': true } ).then( ( res ) => {
				assert.status( res, 200 );
				assert.strictEqual( res.body[ 0 ].title, 'Zotero Article' );
				assert.isInArray( res.body[ 0 ].source, 'Zotero', 'Expected Zotero source' );
				sourceScope.done();
				zoteroScope.done();
			} );
		} );

	} );

	describe( 'wayback enabled', () => {

		const server = new Server();

		before( () => server.start( { wayback: true, zotero: false } ) );

		after( () => server.stop() );

		it( 'skips wayback scrape and falls back to DOI on 415', () => {
			nockDoiFallback( 'text/x-python' );

			nock( 'http://archive.org' )
				.get( '/wayback/available' )
				.query( true )
				.reply( 200, {
					archived_snapshots: {
						closest: {
							status: '200',
							available: true,
							url: 'http://web.archive.org/web/20200101000000/https://www.annualreviews.org/content/journals/' + testDoi,
							timestamp: '20200101000000'
						}
					}
				} );

			return server.query( testUrl ).then( ( res ) => {
				assert.status( res, 200 );
				assert.deepEqual( res.body[ 0 ].DOI, testDoi, 'Incorrect DOI' );
				assert.isInArray( res.body[ 0 ].source, 'Crossref', 'Expected Crossref source' );
			} );
		} );

	} );

} );
