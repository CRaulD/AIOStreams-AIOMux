import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ParsedStream } from '../db/schemas.js';
import {
  pairingConflictReason,
  pendingDownloadReason,
  streamTitleConflictsWithMetadata,
  unplayableVideoReason,
} from './pair-guards.js';
import { isMergeAudioCandidate, isMergeVideoCandidate } from './index.js';

const s = (o: Record<string, unknown>): ParsedStream =>
  ({ id: 'x', type: 'http', url: 'https://h/x.mkv', ...o }) as ParsedStream;
const pf = (o: Record<string, unknown>) => ({
  audioChannels: [],
  visualTags: [],
  audioTags: [],
  languages: [],
  ...o,
});

describe('pendingDownloadReason', () => {
  it('flags uncached, .torrent and placeholder labels', () => {
    assert.equal(pendingDownloadReason(s({ service: { id: 'torbox', cached: false } })), 'uncached');
    assert.equal(pendingDownloadReason(s({ url: 'https://h/a.torrent' })), 'torrent_file');
    assert.equal(pendingDownloadReason(s({ originalName: '⏳ Downloading' })), 'pending_download');
    assert.equal(pendingDownloadReason(s({ service: { id: 'torbox', cached: true } })), null);
  });
  it('is applied by both donor filters', () => {
    const bad = s({ service: { id: 'torbox', cached: false } });
    assert.equal(isMergeVideoCandidate(bad), false);
    assert.equal(isMergeAudioCandidate(bad), false);
  });
});

describe('unplayableVideoReason', () => {
  it('rejects fake 4K AVC, VC-1 and captures', () => {
    assert.equal(unplayableVideoReason(s({ parsedFile: pf({ resolution: '2160p', encode: 'AVC' }) })), 'fake_4k_avc');
    assert.equal(unplayableVideoReason(s({ filename: 'Movie.1080p.VC-1.mkv' })), 'vc1');
    assert.equal(unplayableVideoReason(s({ parsedFile: pf({ quality: 'CAM' }) })), 'capture');
  });
  it('keeps DV+HDR 4K HEVC and plain 1080p x264', () => {
    assert.equal(unplayableVideoReason(s({ parsedFile: pf({ resolution: '2160p', encode: 'HEVC', visualTags: ['DV', 'HDR10+'] }) })), null);
    assert.equal(unplayableVideoReason(s({ parsedFile: pf({ resolution: '2160p', encode: 'HEVC', visualTags: ['DV'] }) })), null);
    assert.equal(unplayableVideoReason(s({ parsedFile: pf({ resolution: '1080p', encode: 'AVC' }) })), null);
  });
  it('rejects Comet/ElfHosted non-debrid placeholder text as invalid_candidate', () => {
    const placeholder = s({
      filename:
        'Non-debrid searches disabled on ElfHosted, use a debrid provider or another instance',
    });
    assert.equal(unplayableVideoReason(placeholder), 'invalid_candidate');
    assert.equal(isMergeVideoCandidate(placeholder), false);
    assert.equal(
      unplayableVideoReason(
        s({
          originalDescription:
            'No debrid account configured for this addon; use a debrid provider',
        })
      ),
      'invalid_candidate'
    );
  });
});

describe('pairingConflictReason', () => {
  it('rejects other episode, season, year, cut and sequel', () => {
    const v = s({ parsedFile: pf({ seasons: [1], episodes: [6], year: '2025' }) });
    assert.equal(pairingConflictReason(v, s({ parsedFile: pf({ seasons: [1], episodes: [5] }) })), 'episode_mismatch');
    assert.equal(pairingConflictReason(v, s({ parsedFile: pf({ seasons: [2], episodes: [6] }) })), 'season_mismatch');
    assert.equal(pairingConflictReason(v, s({ parsedFile: pf({ year: '2019' }) })), 'year_mismatch');
    assert.equal(
      pairingConflictReason(s({ filename: 'A.Extended.Cut.mkv' }), s({ filename: 'A.Theatrical.mkv' })),
      'cut_mismatch'
    );
    assert.equal(
      pairingConflictReason(s({ parsedFile: pf({ title: 'Dune Part 2' }) }), s({ parsedFile: pf({ title: 'Dune' }) })),
      'sequel_mismatch'
    );
  });
  it('lets unlabelled or matching donors through', () => {
    const v = s({ parsedFile: pf({ seasons: [1], episodes: [6], year: '2025' }), filename: 'A.Extended.mkv' });
    assert.equal(pairingConflictReason(v, s({})), null);
    assert.equal(pairingConflictReason(v, s({ parsedFile: pf({ seasons: [1], episodes: [6], year: '2026' }), filename: 'A.Extended.mkv' })), null);
  });

  it('rejects an audio donor whose title belongs to another show', () => {
    const titles = ['Silo'];
    const video = s({
      filename: 'Silo.S03E02.1080p.WEB-DL.x264.mkv',
      parsedFile: pf({ title: 'Silo', seasons: [3], episodes: [2] }),
    });
    const wrongAudio = s({
      filename: 'Continuum.S03E02.PT.mkv',
      parsedFile: pf({ title: 'Continuum', seasons: [3], episodes: [2] }),
    });
    const rightAudio = s({
      filename: 'Silo.S03E02.PT.mkv',
      parsedFile: pf({ title: 'Silo', seasons: [3], episodes: [2] }),
    });
    assert.equal(
      pairingConflictReason(video, wrongAudio, { titles }),
      'title_mismatch'
    );
    assert.equal(pairingConflictReason(video, rightAudio, { titles }), null);
    // Different known aliases of the same requested title are compatible.
    assert.equal(
      pairingConflictReason(
        s({ filename: 'Breaking.Bad.S01E01.mkv', parsedFile: pf({ title: 'Breaking Bad' }) }),
        s({ filename: 'A.Quimica.do.Mal.S01E01.mkv', parsedFile: pf({ title: 'A Química do Mal' }) }),
        { titles: ['Breaking Bad', 'A Química do Mal'] }
      ),
      null
    );
  });

  it('lets unlabelled donors pass the title guard', () => {
    const video = s({
      filename: 'Silo.S03E02.1080p.mkv',
      parsedFile: pf({ title: 'Silo' }),
    });
    const unlabelled = s({ filename: 'Silo.S03E02.PT.mkv' });
    assert.equal(
      pairingConflictReason(video, unlabelled, { titles: ['Silo'] }),
      null
    );
  });
});

describe('streamTitleConflictsWithMetadata', () => {
  const titles = ['Breaking Bad', 'A Química do Mal'];

  it('matches canonical and Portuguese alias titles', () => {
    assert.equal(
      streamTitleConflictsWithMetadata(
        s({ filename: 'Breaking.Bad.S01E01.mkv', parsedFile: pf({ title: 'Breaking Bad' }) }),
        titles
      ),
      false
    );
    assert.equal(
      streamTitleConflictsWithMetadata(
        s({ filename: 'A.Quimica.do.Mal.S01E01.mkv', parsedFile: pf({ title: 'A Quimica do Mal' }) }),
        titles
      ),
      false
    );
  });

  it('flags a different title and ignores generic or missing titles', () => {
    assert.equal(
      streamTitleConflictsWithMetadata(
        s({ filename: 'Continuum.S03E02.mkv', parsedFile: pf({ title: 'Continuum' }) }),
        titles
      ),
      true
    );
    for (const title of [undefined, 'Dublado', 'PT-BR', '']) {
      assert.equal(
        streamTitleConflictsWithMetadata(
          s({ filename: 'Unknown.S01E01.mkv', parsedFile: pf({ title }) }),
          titles
        ),
        false
      );
    }
    assert.equal(
      streamTitleConflictsWithMetadata(
        s({ filename: 'Continuum.S03E02.mkv', parsedFile: pf({ title: 'Continuum' }) }),
        []
      ),
      false
    );
  });
});
