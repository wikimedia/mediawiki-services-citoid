'use strict';

const assert = require( '../../utils/assert.js' );
const Server = require( '../../utils/server.js' );
const nock = require( 'nock' );

const work = { type: 'journal-article', title: [ 'Test' ], URL: 'https://doi.org/10.1234/test' };

function mockCrossrefSearch( items ) {
	nock( 'https://api.crossref.org' )
		.get( '/works/' )
		.query( true )
		.reply( 200, { status: 'ok', 'message-type': 'work-list', message: { items } } );
}

describe( 'Freetext or ambiguous search, classified as "any" input type, i.e. title or citation', () => {

	describe( 'Default config', () => {

		const server = new Server();

		before( () => server.start( { zotero: false } ) );

		after( () => server.stop() );

		beforeEach( () => mockCrossrefSearch( [ work, work ] ) );

		afterEach( () => nock.cleanAll() );

		// Uses json as plain text search term; previously gave error
		it( 'json in search', () => server.query( '{"json":"object"}' )
			.then( ( res ) => {
				assert.status( res, 200 );
			} ) );

		// Uses search; previously gave error
		it( 'javascript in search', () => server.query( 'f<script>alert(1);</script>' )
			.then( ( res ) => {
				assert.status( res, 200 );
			} ) );

		// Uses search; previously gave error
		it( 'localhost:1970', () => server.query( 'localhost:1970' )
			.then( ( res ) => {
				assert.status( res, 200 );
			}, ( err, res ) => {
				assert.fail();
			} ) );

		it( 'should fail for whitespace-only query', () => server.query( ' ' ).then( ( res ) => {
			assert.fail();
		}, ( err ) => {
			assert.status( err, 400 );
			assert.deepEqual( err.body, { error: "No 'search' value specified" } );
		} ) );
	} );

	describe( 'Empty Crossref results', () => {

		const server = new Server();

		before( () => server.start( { zotero: false } ) );

		after( () => server.stop() );

		afterEach( () => nock.cleanAll() );

		// Test that empty results from crossRef returns 404
		it( 'No results returns 404', () => {
			mockCrossrefSearch( [] );
			return assert.fails( server.query( 'User:L' ), ( err ) => {
				assert.status( err, 404 );
				assert.deepEqual( err.body, { error: 'No results for search term User:L' } );
			} );
		} );
	} );

} );
