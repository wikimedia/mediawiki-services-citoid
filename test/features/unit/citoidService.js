'use strict';

const assert = require( '../../utils/assert.js' );
const CitoidService = require( '../../../lib/CitoidService.js' );

function routeSearch( search, zotero ) {
	const statsInputTypes = [];
	const service = Object.create( CitoidService.prototype );
	service.conf = { zotero };
	service.stats = {
		format: { increment: () => {} },
		input: { increment: ( count, labels ) => statsInputTypes.push( ...labels ) }
	};
	service.requestFromURL = () => Promise.resolve();
	service.requestFromDOI = () => Promise.resolve();
	service.requestFromPM = () => Promise.resolve();
	service.requestFromSearch = () => Promise.resolve();
	service.requestToZotISBN = () => Promise.resolve();

	const cr = {
		logger: { log: () => {} },
		search,
		format: 'mediawiki',
		request: {},
		doi: null,
		response: { citations: [] },
		getResults: []
	};

	return service.addResponseFunction( cr ).then( () => ( {
		citations: cr.response.citations.map( ( citation ) => [ citation.idType, citation.idValue ] ),
		doi: cr.doi,
		qid: cr.response.citations.map( ( citation ) => citation.qid ).find( Boolean ) || null,
		timingLabel: cr.request.inputType,
		statsInputTypes
	} ) );
}

function expectedRouting( expected ) {
	const { statsInputType, ...routing } = expected;
	return Object.assign( { doi: null, qid: null }, routing, { statsInputTypes: [ statsInputType ] } );
}

function assertRouting( search, expected, expectedWithZotero = expected ) {
	return Promise.all( [ routeSearch( search, false ), routeSearch( search, true ) ] )
		.then( ( [ routingWithoutZotero, routingWithZotero ] ) => {
			assert.deepEqual( routingWithoutZotero, expectedRouting( expected ), 'Without Zotero' );
			assert.deepEqual( routingWithZotero, expectedRouting( expectedWithZotero ), 'With Zotero' );
		} );
}

describe( 'lib/CitoidService.js addResponseFunction input routing', () => {

	describe( 'PubMed Central URLs', () => {

		// We don't try the URL as a fallback, because PubMed usually blocks
		// web requests. Thus there is one citation, but the input type is 'multiple'.
		// TODO: Fix a regression. Record 'url' in the input stats, because the input
		// is a URL. Use 'pmcid' as the timing label, because there is only one lookup.
		// Commit a1d0579 ("Add input type to latency info") changed the input stats
		// from 'url' to 'multiple'.
		it( 'old host', () => assertRouting( 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3605911/', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'new host', () => assertRouting( 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3605911/', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'old host without scheme', () => assertRouting( 'www.ncbi.nlm.nih.gov/pmc/articles/PMC3605911/', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'new host without scheme', () => assertRouting( 'pmc.ncbi.nlm.nih.gov/articles/PMC3605911', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

	} );

	describe( 'PubMed URLs', () => {

		// We don't try the URL as a fallback, because PubMed usually blocks
		// web requests. Thus there is one citation, but the input type is 'multiple'.
		// TODO: Fix a regression. Record 'url' in the input stats, because the input
		// is a URL. Use 'pmid' as the timing label, because there is only one lookup.
		// Commit a1d0579 ("Add input type to latency info") changed the input stats
		// from 'url' to 'multiple'.
		it( 'old host', () => assertRouting( 'https://www.ncbi.nlm.nih.gov/pubmed/23555215', {
			citations: [ [ 'pmid', '23555215' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'new host', () => assertRouting( 'https://pubmed.ncbi.nlm.nih.gov/23555215/', {
			citations: [ [ 'pmid', '23555215' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'new host without scheme', () => assertRouting( 'pubmed.ncbi.nlm.nih.gov/23555215', {
			citations: [ [ 'pmid', '23555215' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'old host; ignores the numbers after the PMID', () => assertRouting( 'http://www.ncbi.nlm.nih.gov/pubmed/20729678/56567', {
			citations: [ [ 'pmid', '20729678' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

		it( 'new host; ignores the numbers after the PMID', () => assertRouting( 'http://pubmed.ncbi.nlm.nih.gov/20729678/56567', {
			citations: [ [ 'pmid', '20729678' ] ],
			timingLabel: 'multiple',
			statsInputType: 'multiple'
		} ) );

	} );

	describe( 'DOIs', () => {

		it( 'bare doi', () => assertRouting( '10.1000/xyz123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'with doi: prefix and no space', () => assertRouting( 'doi:10.1000/xyz123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'upper case prefix and DOI; makes the DOI lower case', () => assertRouting( 'DOI 10.1000/XYZ123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'with capitialised DOI: prefix and space', () => assertRouting( 'DOI: 10.1017/s0305004100013554', {
			citations: [ [ 'doi', '10.1017/s0305004100013554' ] ],
			doi: '10.1017/s0305004100013554',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'keeps angle brackets- this is a real doi', () => assertRouting( '10.1002/1096-8628(20000612)96:3<302::aid-ajmg13>3.0.co;2-i', {
			citations: [ [ 'doi', '10.1002/1096-8628(20000612)96:3<302::aid-ajmg13>3.0.co;2-i' ] ],
			doi: '10.1002/1096-8628(20000612)96:3<302::aid-ajmg13>3.0.co;2-i',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		// TODO: Delete DOIs containing bad input
		it( 'does not encode the DOI', () => assertRouting( '10.1000/f<script>alert(1);</script>', {
			citations: [ [ 'doi', '10.1000/f<script>alert(1);</script>' ] ],
			doi: '10.1000/f<script>alert(1);</script>',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		// TODO: Remove a quote at the end of the DOI.
		it( 'erroneously keeps a single quote', () => assertRouting( '10.1007/11926078_68\'', {
			citations: [ [ 'doi', '10.1007/11926078_68\'' ] ],
			doi: '10.1007/11926078_68\'',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		// Legacy spec allowed ? in DOIs; this is no longer allowed, but some dois contain them.
		it( 'URL without scheme or www.; uses the DOI and keeps the query string in it', () => assertRouting( 'example.com/10.1542/peds.2007-2362?uid=3739832&uid=2&uid=4&uid=3739256&sid=21105503736473', {
			citations: [ [ 'doi', '10.1542/peds.2007-2362?uid=3739832&uid=2&uid=4&uid=3739256&sid=21105503736473' ] ],
			doi: '10.1542/peds.2007-2362?uid=3739832&uid=2&uid=4&uid=3739256&sid=21105503736473',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'DOI in free text; uses the DOI only, without open search', () => assertRouting( 'Kingsolver JG, Hoekstra HE, Hoekstra JM, Berrigan D, Vignieri SN, Hill CE, Hoang A, Gibert P, Beerli P (2001) Data from: The strength of phenotypic selection in natural populations. Dryad Digital Repository. doi:10.5061/dryad.166', {
			citations: [ [ 'doi', '10.5061/dryad.166' ] ],
			doi: '10.5061/dryad.166',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

	} );

	describe( 'Wikidata QIDs', () => {

		it( 'Q42', () => assertRouting( 'Q42', {
			citations: [ [ 'url', 'https://www.wikidata.org/wiki/Q42' ] ],
			qid: 'Q42',
			timingLabel: 'qid',
			statsInputType: 'qid'
		} ) );

		it( 'lower case; makes the QID upper case but keeps the lower case in the Wikidata URL', () => assertRouting( 'q42', {
			citations: [ [ 'url', 'https://www.wikidata.org/wiki/q42' ] ],
			qid: 'Q42',
			timingLabel: 'qid',
			statsInputType: 'qid'
		} ) );

		it( 'other text after the QID; uses open search', () => assertRouting( 'Q42 extra', {
			citations: [ [ 'any', 'Q42 extra' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'PMCIDs', () => {

		it( 'bare pmcid with prefix', () => assertRouting( 'PMC3605911', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'pmcid',
			statsInputType: 'pmcid'
		} ) );

		it( 'finds the PMCID in other text', () => assertRouting( 'Volz EM, Koelle K, Bedford T. Viral phylodynamics. PLoS Comput Biol. PMCID: PMC3605911.', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'pmcid',
			statsInputType: 'pmcid'
		} ) );

	} );

	describe( 'ISBNs', () => {

		it( 'bare isbn with no dashes', () => assertRouting( '9780810935310', {
			citations: [ [ 'any', '9780810935310' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '9780810935310' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		it( 'removes hyphens', () => assertRouting( '978-0-8109-3531-0', {
			citations: [ [ 'any', '978-0-8109-3531-0' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '9780810935310' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		it( 'removes hyphens in other positions', () => assertRouting( '978-0-596-51979-7', {
			citations: [ [ 'any', '978-0-596-51979-7' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '9780596519797' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		it( 'removes spaces', () => assertRouting( '979 1029801297', {
			citations: [ [ 'any', '979 1029801297' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '9791029801297' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		it( 'ISBN-10', () => assertRouting( '0810935317', {
			citations: [ [ 'any', '0810935317' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '0810935317' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		it( 'ten digits with a wrong check digit', () => assertRouting( '1234567890', {
			citations: [ [ 'any', '1234567890' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '1234567890' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

	} );

	describe( 'PMIDs', () => {

		// A number with one to nine digits and no leading zero can be a PMID or a
		// PMCID, so we try both. Only the 'PMID ' prefix limits it to a PMID.
		// The timing stats record 'multiple', and the input stats record 'pmid'.
		it( 'one digit, the fewest that the PMID pattern accepts', () => assertRouting( '1', {
			citations: [
				[ 'pmid', '1' ],
				[ 'pmcid', 'PMC1' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'pmid'
		} ) );

		it( 'eight digits, as a typical PMID', () => assertRouting( '23555215', {
			citations: [
				[ 'pmid', '23555215' ],
				[ 'pmcid', 'PMC23555215' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'pmid'
		} ) );

		it( 'nine digits, the most that the PMID pattern accepts', () => assertRouting( '123456789', {
			citations: [
				[ 'pmid', '123456789' ],
				[ 'pmcid', 'PMC123456789' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'pmid'
		} ) );

		it( 'leading zero; uses open search', () => assertRouting( '01234567', {
			citations: [ [ 'any', '01234567' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'PMID prefix; tries the number as PMID only', () => assertRouting( 'PMID 23555215', {
			citations: [ [ 'pmid', '23555215' ] ],
			timingLabel: 'pmid',
			statsInputType: 'pmid'
		} ) );

		// The ISBN check is before the PMID check, so a number with ten or more
		// digits is never a PMID. No PMID has ten digits.
		it( 'PMID prefix and ten digits; ignores the prefix', () => assertRouting( 'PMID 1234567890', {
			citations: [ [ 'any', 'PMID 1234567890' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '1234567890' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

		// TODO: Do not use the first ten digits of a longer number as an ISBN.
		it( 'eleven digits; uses the first ten digits as an ISBN with Zotero', () => assertRouting( '12345678901', {
			citations: [ [ 'any', '12345678901' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		}, {
			citations: [ [ 'isbn', '1234567890' ] ],
			timingLabel: 'isbn',
			statsInputType: 'isbn'
		} ) );

	} );

	describe( 'URLs with a scheme', () => {

		it( 'http://example.com', () => assertRouting( 'http://example.com', {
			citations: [ [ 'url', 'http://example.com' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'no period in the host', () => assertRouting( 'http://localhost:1970', {
			citations: [ [ 'url', 'http://localhost:1970' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'upper case scheme does not match the prefix, so the URL is parsed and made lower case', () => assertRouting( 'HTTP://example.com', {
			citations: [ [ 'url', 'http://example.com/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'mixed case scheme and host do not match the prefix, so they are made lower case; keeps the path', () => assertRouting( 'Https://Example.com/a', {
			citations: [ [ 'url', 'https://example.com/a' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'DOI in the path; uses the URL and keeps the DOI', () => assertRouting( 'https://example.com/article/10.1000/xyz123', {
			citations: [ [ 'url', 'https://example.com/article/10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'uses the URL and keeps the DOI', () => assertRouting( 'https://doi.org/10.1000/xyz123', {
			citations: [ [ 'url', 'https://doi.org/10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Route an upper case scheme the same as a lower case scheme.
		it( 'upper case scheme does not match the prefix, so the DOI is used instead of the URL', () => assertRouting( 'HTTPS://doi.org/10.1000/xyz123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		// TODO: Remove a quote at the end of the DOI.
		it( 'keeps a single quote', () => assertRouting( 'http://DOI.org/10.1007/11926078_68\'', {
			citations: [ [ 'url', 'http://DOI.org/10.1007/11926078_68\'' ] ],
			doi: '10.1007/11926078_68\'',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Remove a quote at the end of the DOI.
		it( 'encodes a double quote', () => assertRouting( 'http://DOI.org/10.1007/11926078_68"', {
			citations: [ [ 'url', 'http://DOI.org/10.1007/11926078_68%22' ] ],
			doi: '10.1007/11926078_68%22',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'keeps the upper case host', () => assertRouting( 'http://dx.DOI.org/10.1234/dx', {
			citations: [ [ 'url', 'http://dx.DOI.org/10.1234/dx' ] ],
			doi: '10.1234/dx',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'restricted host; keeps the DOI', () => assertRouting( 'http://localhost/10.1086/378695', {
			citations: [ [ 'url', 'http://localhost/10.1086/378695' ] ],
			doi: '10.1086/378695',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Use open search and the URL from the text.
		it( 'text after the URL; uses all of the input as one URL', () => assertRouting( 'http://www.example.com withspace', {
			citations: [ [ 'url', 'http://www.example.com%20withspace' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'upper case scheme with text after it; uses open search and the URL from the text', () => assertRouting( 'HTTP://example.com Title text', {
			citations: [
				[ 'any', 'HTTP://example.com Title text' ],
				[ 'url', 'http://example.com/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'URLs that start with www.', () => {

		it( 'www.example.com', () => assertRouting( 'www.example.com', {
			citations: [ [ 'url', 'http://www.example.com' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'keeps the case of the path', () => assertRouting( 'www.mediawiki.org/wiki/Citoid/Enabling_Citoid_on_your_wiki', {
			citations: [ [ 'url', 'http://www.mediawiki.org/wiki/Citoid/Enabling_Citoid_on_your_wiki' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Route an upper case www. the same as a lower case www.
		it( 'upper case www. does not match the prefix, so the URL is parsed with https and made lower case', () => assertRouting( 'WWW.example.com', {
			citations: [ [ 'url', 'https://www.example.com/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'mixed case www. does not match the prefix, so the URL is parsed with https and made lower case; keeps the path', () => assertRouting( 'Www.Example.com/page', {
			citations: [ [ 'url', 'https://www.example.com/page' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'one period does not match the prefix, so the URL is parsed with https', () => assertRouting( 'www.example', {
			citations: [ [ 'url', 'https://www.example/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'uses the URL and keeps the DOI', () => assertRouting( 'www.doi.org/10.1000/xyz123', {
			citations: [ [ 'url', 'http://www.doi.org/10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Route an upper case www. the same as a lower case www.
		it( 'upper case www. does not match the prefix, so the DOI is used instead of the URL', () => assertRouting( 'WWW.doi.org/10.1000/xyz123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'spaces after www.; uses open search only', () => assertRouting( 'www. some title words', {
			citations: [ [ 'any', 'www. some title words' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		// TODO: Do not make a URL from one word.
		it( 'one period then spaces; uses open search and a URL from the first word', () => assertRouting( 'www.Smith and Jones', {
			citations: [
				[ 'any', 'www.Smith and Jones' ],
				[ 'url', 'https://www.smith/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'URLs that start with //', () => {

		it( 'parsed with https', () => assertRouting( '//example.com', {
			citations: [ [ 'url', 'https://example.com/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'uses the DOI instead of the URL', () => assertRouting( '//doi.org/10.1000/xyz123', {
			citations: [ [ 'doi', '10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'doi',
			statsInputType: 'doi'
		} ) );

		it( 'uses open search', () => assertRouting( '// a comment in free text', {
			citations: [ [ 'any', '// a comment in free text' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'not a QID; uses open search', () => assertRouting( '//Q42', {
			citations: [ [ 'any', '//Q42' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'not a PMID; uses open search', () => assertRouting( '//12345678', {
			citations: [ [ 'any', '//12345678' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'URLs without a scheme or www.', () => {

		it( 'period and no spaces; parsed with https', () => assertRouting( 'example.com', {
			citations: [ [ 'url', 'https://example.com/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'keeps the query string', () => assertRouting( 'en.wikipedia.org/w/index.php?title=Internet_Assigned_Numbers_Authority&oldid=664999436', {
			citations: [ [ 'url', 'https://en.wikipedia.org/w/index.php?title=Internet_Assigned_Numbers_Authority&oldid=664999436' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'invalid host; uses the URL', () => assertRouting( 'example./com', {
			citations: [ [ 'url', 'https://example./com' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'uses the URL', () => assertRouting( 'mailto:name@example.com', {
			citations: [ [ 'url', 'mailto:name@example.com' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'no period; uses open search', () => assertRouting( 'localhost:1970', {
			citations: [ [ 'any', 'localhost:1970' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'spaces; uses open search only', () => assertRouting( 'example.com/spaces in url', {
			citations: [ [ 'any', 'example.com/spaces in url' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'Archived URLs', () => {

		it( 'https://web.archive.org/web/20131021085548/http://www.nbcnews.com/health/a', () => assertRouting( 'https://web.archive.org/web/20131021085548/http://www.nbcnews.com/health/a', {
			citations: [ [ 'url', 'https://web.archive.org/web/20131021085548/http://www.nbcnews.com/health/a' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'archived DOI URL; uses the archived URL and keeps the DOI', () => assertRouting( 'https://web.archive.org/web/20200101000000/https://doi.org/10.1000/xyz123', {
			citations: [ [ 'url', 'https://web.archive.org/web/20200101000000/https://doi.org/10.1000/xyz123' ] ],
			doi: '10.1000/xyz123',
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		it( 'archived PubMed URL; uses the archived URL', () => assertRouting( 'https://web.archive.org/web/20200101000000/https://pubmed.ncbi.nlm.nih.gov/23555215/', {
			citations: [ [ 'url', 'https://web.archive.org/web/20200101000000/https://pubmed.ncbi.nlm.nih.gov/23555215/' ] ],
			timingLabel: 'url',
			statsInputType: 'url'
		} ) );

		// TODO: Use the archived URL.
		it( 'archived PubMed Central URL without scheme does not match the prefix, so the PMCID is used instead of the archived URL', () => assertRouting( 'web.archive.org/web/20200101000000/https://pmc.ncbi.nlm.nih.gov/articles/PMC3605911/', {
			citations: [ [ 'pmcid', 'PMC3605911' ] ],
			timingLabel: 'pmcid',
			statsInputType: 'pmcid'
		} ) );

	} );

	describe( 'URLs in free text', () => {

		it( 'The Title. www.example.com. Accessed 5/3/18', () => assertRouting( 'The Title. www.example.com. Accessed 5/3/18', {
			citations: [
				[ 'any', 'The Title. www.example.com. Accessed 5/3/18' ],
				[ 'url', 'https://www.example.com/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

		it( 'URL in angle brackets', () => assertRouting( 'Title. Available at: <http://www.example.com>. Accessed on May 19, 1998.', {
			citations: [
				[ 'any', 'Title. Available at: <http://www.example.com>. Accessed on May 19, 1998.' ],
				[ 'url', 'http://www.example.com/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

		it( 'www. URL in angle brackets; parsed with https', () => assertRouting( 'Title. Available at: <www.example.com>. Accessed on May 19, 1998.', {
			citations: [
				[ 'any', 'Title. Available at: <www.example.com>. Accessed on May 19, 1998.' ],
				[ 'url', 'https://www.example.com/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

		it( 'Frederico Girosi; Gary King, 2006, ‘Cause of Death Data’, http://hdl.handle.net/1902.1/UOVMCPSWOL UNF:3:9JU+SmVyHgwRhAKclQ85Cg== IQSS Dataverse Network [Distributor] V3 [Version].', () => assertRouting( 'Frederico Girosi; Gary King, 2006, ‘Cause of Death Data’, http://hdl.handle.net/1902.1/UOVMCPSWOL UNF:3:9JU+SmVyHgwRhAKclQ85Cg== IQSS Dataverse Network [Distributor] V3 [Version].', {
			citations: [
				[ 'any', 'Frederico Girosi; Gary King, 2006, ‘Cause of Death Data’, http://hdl.handle.net/1902.1/UOVMCPSWOL UNF:3:9JU+SmVyHgwRhAKclQ85Cg== IQSS Dataverse Network [Distributor] V3 [Version].' ],
				[ 'url', 'http://hdl.handle.net/1902.1/UOVMCPSWOL' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

		it( 'citation template with pipes', () => assertRouting( '<ref>{{cite web |url=http://www.example.com |access-date=January 22, 2022}}</ref>', {
			citations: [
				[ 'any', '<ref>{{cite web |url=http://www.example.com |access-date=January 22, 2022}}</ref>' ],
				[ 'url', 'http://www.example.com/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

		it( 'plus signs for spaces; the URL keeps a plus sign', () => assertRouting( '<ref>{{cite+web+|url=http://www.example.com+|access-date=January+22,+2022}}</ref>', {
			citations: [
				[ 'any', '<ref>{{cite+web+|url=http://www.example.com+|access-date=January+22,+2022}}</ref>' ],
				[ 'url', 'http://www.example.com+/' ]
			],
			timingLabel: 'multiple',
			statsInputType: 'any'
		} ) );

	} );

	describe( 'Free text', () => {

		it( 'one word', () => assertRouting( 'mediawiki', {
			citations: [ [ 'any', 'mediawiki' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'The Lord of the Rings', () => assertRouting( 'The Lord of the Rings', {
			citations: [ [ 'any', 'The Lord of the Rings' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( '{"json":"object"}', () => assertRouting( '{"json":"object"}', {
			citations: [ [ 'any', '{"json":"object"}' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'f<script>alert(1);</script>', () => assertRouting( 'f<script>alert(1);</script>', {
			citations: [ [ 'any', 'f<script>alert(1);</script>' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

		it( 'User:L', () => assertRouting( 'User:L', {
			citations: [ [ 'any', 'User:L' ] ],
			timingLabel: 'any',
			statsInputType: 'any'
		} ) );

	} );

} );
