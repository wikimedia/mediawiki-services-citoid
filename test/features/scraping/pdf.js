'use strict';

const assert = require( '../../utils/assert.js' );
const Server = require( '../../utils/server.js' );
const nock = require( 'nock' );

const server = new Server();
const sourcePdfUrl = 'https://upload.wikimedia.org/wikipedia/commons/9/98/Coloring_page_for_Wikipedia_Day_2019_in_NYC.pdf';
const domainNameOfSourcePdfUrl = 'wikimedia.org';
const testDoi = '10.1234/example.pdf';
const pdfWithEmbeddedDoiUrl = `https://example.com/${ testDoi }`;
const redirectedPdfUrl = 'https://example.com/redirected.pdf';
const doiTargetArticleUrl = 'https://example.com/article';
const doiTargetPdfUrl = 'https://example.com/doi-article.pdf';

const nockPDF = ( url = sourcePdfUrl ) => nock( new URL( url ).origin )
	.get( new URL( url ).pathname )
	.reply( 200, undefined, { 'Content-Type': 'application/pdf' } );

const nockFailedDOIResolution = () => {
	nock( 'https://doi.org' )
		.get( `/${ testDoi }` )
		.reply( 302, undefined, { Location: doiTargetArticleUrl } );

	// Make the article scraping for the DOI fail
	nock( 'https://example.com' )
		.get( '/article' )
		.reply( 404 );

	// make sure the crossref fallback fails as well
	nock( 'https://api.crossref.org' )
		.get( `/works/${ encodeURIComponent( testDoi ) }` )
		.query( true )
		.reply( 404 );
};

const nockPDFDOIResolution = () => {
	nock( 'https://doi.org' )
		.get( `/${ testDoi }` )
		.reply( 302, undefined, { Location: doiTargetPdfUrl } );

	// DOI Target article will return a PDF content type
	nockPDF( doiTargetPdfUrl );

	// make sure the crossref fallback (after rejecting the PDF scraping) also doesn't return anything useful
	nock( 'https://api.crossref.org' )
		.get( `/works/${ encodeURIComponent( testDoi ) }` )
		.query( true )
		.reply( 404 );
};

const assertNoSupportErr = ( err ) => {
	assert.status( err, 415 );
	assert.deepEqual( err.body.error, 'The remote document is not in a supported format' );
	assert.deepEqual( err.body.contentType, 'application/pdf' );
};

const assertSuccess = ( url = sourcePdfUrl, title = domainNameOfSourcePdfUrl ) => ( res ) => {
	assert.status( res, 200 );
	const citation = res.body[ 0 ];
	assert.strictEqual( citation.itemType, 'webpage' );
	assert.strictEqual( citation.url, url );
	assert.strictEqual( citation.websiteTitle, new URL( url ).hostname );
	assert.strictEqual( citation.title, title );
	assert.ok( citation.accessDate );
	assert.ok( citation.source.includes( 'pdf-mvp' ) );
};

describe( 'handles pdf files correctly without zotero', () => {

	before( () => server.start( { zotero: false } ) );

	after( () => server.stop() );

	beforeEach( nockPDF );

	afterEach( () => nock.cleanAll() );

	it( 'PDF contentType returns 415 unsupported with pdf-support flag off', () => server.query( sourcePdfUrl )
		.then( () => {
			assert.fail();
		}, assertNoSupportErr ) );

	it( 'PDF contentType returns webpage citation with pdf-support flag', () => server.query( sourcePdfUrl, 'mediawiki', 'en', { 'pdf-support': true } )
		.then( assertSuccess() ) );

	it( 'returns a PDF citation when DOI resolution and Crossref fail', () => {
		nockPDF( pdfWithEmbeddedDoiUrl );
		nockFailedDOIResolution();
		return server.query( pdfWithEmbeddedDoiUrl, 'mediawiki', 'en', { 'pdf-support': true } )
			.then( assertSuccess( pdfWithEmbeddedDoiUrl, 'example.com' ) );
	} );

	it( 'keeps the input PDF URL when the DOI resolves to a different PDF', () => {
		nockPDF( pdfWithEmbeddedDoiUrl );
		nockPDFDOIResolution();
		return server.query( pdfWithEmbeddedDoiUrl, 'mediawiki', 'en', { 'pdf-support': true } )
			.then( assertSuccess( pdfWithEmbeddedDoiUrl, 'example.com' ) );
	} );

	it( 'keeps the resolved input PDF URL after a failed DOI lookup', () => {
		nock( 'https://example.com' )
			.get( `/${ testDoi }` )
			.reply( 302, undefined, { Location: redirectedPdfUrl } );
		nockPDF( redirectedPdfUrl );
		nockPDFDOIResolution();
		return server.query( pdfWithEmbeddedDoiUrl, 'mediawiki', 'en', { 'pdf-support': true } )
			.then( assertSuccess( redirectedPdfUrl, 'example.com' ) );
	} );

} );

describe( 'handles pdf files correctly with zotero', () => {

	before( () => server.start( { zotero: true } ) );

	after( () => server.stop() );

	beforeEach( nockPDF );

	afterEach( () => nock.cleanAll() );

	it( 'PDF contentType returns 415 unsupported with pdf-support flag off', () => server.query( sourcePdfUrl )
		.then( () => {
			assert.fail();
		}, assertNoSupportErr ) );

	it( 'PDF contentType returns webpage citation with pdf-support flag', () => server.query( sourcePdfUrl, 'mediawiki', 'en', { 'pdf-support': true } )
		.then( assertSuccess() ) );

	it( 'returns a PDF citation when Zotero, DOI resolution, and Crossref fail', () => {
		nockPDF( pdfWithEmbeddedDoiUrl );
		nockFailedDOIResolution();
		nock( 'http://127.0.0.1:1969' )
			.post( '/search', testDoi )
			.reply( 503 );
		return server.query( pdfWithEmbeddedDoiUrl, 'mediawiki', 'en', { 'pdf-support': true } )
			.then( assertSuccess( pdfWithEmbeddedDoiUrl, 'example.com' ) );
	} );

	it( 'keeps the input PDF URL when Zotero fails and the DOI resolves to a different PDF', () => {
		nockPDF( pdfWithEmbeddedDoiUrl );
		nockPDFDOIResolution();
		nock( 'http://127.0.0.1:1969' )
			.post( '/search', testDoi )
			.reply( 503 );
		return server.query( pdfWithEmbeddedDoiUrl, 'mediawiki', 'en', { 'pdf-support': true } )
			.then( assertSuccess( pdfWithEmbeddedDoiUrl, 'example.com' ) );
	} );

} );
