import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
    Animated,
    View,
    Text,
    FlatList,
    TouchableOpacity,
    ActivityIndicator,
    StyleSheet,
    ScrollView,
    Image,
    Alert,
    BackHandler,
    Platform,
    RefreshControl,
    useWindowDimensions,
    NativeSyntheticEvent,
    NativeScrollEvent,
} from 'react-native';
import * as Sharing from 'expo-sharing';
import { ArtistsTab } from './ArtistTab';
import { AlbumsTab } from './AlbumsTab';
import { VideosTab } from './VideosTab';
import { CompletedDownloadInfo, DownloadsTab } from './DownloadsTab';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Search, ArrowUpDown, Settings } from 'lucide-react-native';
import { MainTab, SortOption, Track } from '../../types/music';
import { requestAudioPermission } from '../../permissions/audioPermissions';
import {
    scanLocalAudioLibrary,
    scanMissingAudioTracks,
    upsertSingleDownloadedAudio,
} from '../../storage/scanner/mediaScanner';
import {
    FastScrollAnchor,
    FastScrollMode,
    FastScrollPill,
    offsetToRailProgress,
} from '../components/FastScrollPill';
import { getVisibleTracks, softDeleteTracks, updateTrackMetadata } from '../../storage/database/db';
import { SONG_CARD_HEIGHT, SongCard } from '../components/SongCard';
import { useTheme } from '../../theme/ThemeContext';
import { SortModal } from '../components/SortModal';
import { SearchModal } from '../components/SearchModal';
import { SettingsModal } from './SettingsModal';
import { PlaylistsTab } from './PlaylistsTab';
import { FoldersTab } from './FoldersTab';
import { usePlayer } from '../../audio-engine/PlayerContext';
import { MiniPlayer } from '../components/MiniPlayer';
import { readTrackTags } from '../../../modules/snow-metadata';
import { FullPlayerModal } from './FullPlayerModal';
import { SelectionActionBar } from '../components/SelectionActionBar';
import { AddToPlaylistModal } from '../components/AddToPlaylistModal';
import { pickWebAudioFiles } from '../../storage/scanner/webAudioPicker';
import { useI18n } from '../../i18n/LanguageContext';
import { LanguageCode, TranslationKey } from '../../i18n/types';

const TABS: { key: MainTab; labelKey: TranslationKey }[] = [
    { key: 'downloads', labelKey: 'tabs.downloads' },
    { key: 'songs', labelKey: 'tabs.songs' },
    { key: 'playlists', labelKey: 'tabs.playlists' },
    { key: 'folders', labelKey: 'tabs.folders' },
    { key: 'artists', labelKey: 'tabs.artists' },
    { key: 'albums', labelKey: 'tabs.albums' },
    { key: 'videos', labelKey: 'tabs.videos' },
];

// Canciones sigue siendo la sección por defecto al abrir Snow Beats
const DEFAULT_TAB_INDEX = 1;
const INDICATOR_BASE_WIDTH = 100;

const MONTH_HEADER_HEIGHT = 34;

// Alfabetos por idioma (escalable para añadir nuevos idiomas sin tocar la lógica)
const ALPHABETS_BY_LANGUAGE: Record<LanguageCode, readonly string[]> = {
    es: [
        '#', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L',
        'M', 'N', 'Ñ', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
    ],
    en: [
        '#', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L',
        'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
    ],
};

const FULL_MONTHS_BY_LANGUAGE: Record<LanguageCode, readonly string[]> = {
    es: [
        'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
        'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
    ],
    en: [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ],
};

const SHORT_MONTHS_BY_LANGUAGE: Record<LanguageCode, readonly string[]> = {
    es: ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'],
    en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

function getAlphabetForLanguage(language: LanguageCode): readonly string[] {
    return ALPHABETS_BY_LANGUAGE[language] ?? ALPHABETS_BY_LANGUAGE.en;
}

function getAlphaBucket(raw: string, language: LanguageCode): string {
    const trimmed = (raw || '').trim();
    if (!trimmed) return '#';
    const firstNfc = trimmed.normalize('NFC')[0]?.toUpperCase() ?? '';
    if (language === 'es' && firstNfc === 'Ñ') {
        return 'Ñ';
    }
    const base = firstNfc.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (base >= 'A' && base <= 'Z') {
        return base;
    }
    return '#';
}

function compareByAlphaLanguage(
    a: string,
    b: string,
    language: LanguageCode,
    localeTag: string,
    descending: boolean
): number {
    const alphabet = getAlphabetForLanguage(language);
    const rankA = alphabet.indexOf(getAlphaBucket(a, language));
    const rankB = alphabet.indexOf(getAlphaBucket(b, language));
    if (rankA !== rankB) {
        return descending ? rankB - rankA : rankA - rankB;
    }
    const cmp = (a || '').localeCompare(b || '', localeTag, { sensitivity: 'base' });
    return descending ? -cmp : cmp;
}

function normalizeTimestampMs(raw: number): number {
    if (!raw || !Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 1e11 ? raw * 1000 : raw;
}

function getFastScrollMode(sortBy: SortOption): FastScrollMode {
    if (sortBy === 'date_desc' || sortBy === 'date_asc') return 'time';
    if (
        sortBy === 'title_asc' ||
        sortBy === 'title_desc' ||
        sortBy === 'artist_asc' ||
        sortBy === 'artist_desc'
    ) {
        return 'alpha';
    }
    return 'none';
}

// Ordena la lista en memoria replicando el criterio activo y respetando el alfabeto del idioma actual
function sortTracksInMemory(
    list: Track[],
    sortBy: SortOption,
    language: LanguageCode,
    localeTag: string
): Track[] {
    const copy = [...list];
    switch (sortBy) {
        case 'date_desc':
            return copy.sort((a, b) => normalizeTimestampMs(b.creationTime) - normalizeTimestampMs(a.creationTime));
        case 'date_asc':
            return copy.sort((a, b) => normalizeTimestampMs(a.creationTime) - normalizeTimestampMs(b.creationTime));
        case 'most_played':
            return copy.sort(
                (a, b) =>
                    b.playCount - a.playCount ||
                    a.title.localeCompare(b.title, localeTag, { sensitivity: 'base' })
            );
        case 'title_asc':
            return copy.sort((a, b) =>
                compareByAlphaLanguage(a.title, b.title, language, localeTag, false)
            );
        case 'title_desc':
            return copy.sort((a, b) =>
                compareByAlphaLanguage(a.title, b.title, language, localeTag, true)
            );
        case 'artist_asc':
            return copy.sort(
                (a, b) =>
                    compareByAlphaLanguage(a.artist, b.artist, language, localeTag, false) ||
                    compareByAlphaLanguage(a.title, b.title, language, localeTag, false)
            );
        case 'artist_desc':
            return copy.sort(
                (a, b) =>
                    compareByAlphaLanguage(a.artist, b.artist, language, localeTag, true) ||
                    compareByAlphaLanguage(a.title, b.title, language, localeTag, false)
            );
        case 'duration_asc':
            return copy.sort((a, b) => a.duration - b.duration);
        case 'duration_desc':
            return copy.sort((a, b) => b.duration - a.duration);
        default:
            return copy;
    }
}

type SongsListItem =
    | {
          type: 'header';
          key: string;
          label: string;
          count: number;
      }
    | {
          type: 'track';
          key: string;
          track: Track;
      };

// Pequeña pestaña separadora indicando el mes (visible solo al ordenar por tiempo)
const MonthDividerRow: React.FC<{
    label: string;
    isLightText: boolean;
    fgColor: string;
    mutedColor: string;
}> = React.memo(({ label, isLightText, fgColor, mutedColor }) => (
    <View style={styles.monthDividerRow}>
        <View
            style={[
                styles.monthTabBadge,
                {
                    backgroundColor: isLightText
                        ? 'rgba(255, 255, 255, 0.12)'
                        : 'rgba(17, 24, 39, 0.08)',
                    borderColor: isLightText
                        ? 'rgba(255, 255, 255, 0.22)'
                        : 'rgba(17, 24, 39, 0.18)',
                },
            ]}
        >
            <Text style={[styles.monthTabText, { color: fgColor }]} numberOfLines={1}>
                {label}
            </Text>
        </View>
        <View
            style={[
                styles.monthDividerLine,
                {
                    backgroundColor: isLightText
                        ? 'rgba(255, 255, 255, 0.14)'
                        : 'rgba(17, 24, 39, 0.14)',
                },
            ]}
        />
    </View>
));
MonthDividerRow.displayName = 'MonthDividerRow';

interface SongsListPaneProps {
    tracks: Track[];
    sortBy: SortOption;
    selectedIds: string[];
    currentTrackId: string | null;
    isPlaying: boolean;
    refreshing: boolean;
    onRefresh: () => void;
    fgColor: string;
    mutedColor: string;
    isLightText: boolean;
    onToggleSelect: (id: string) => void;
    onClearSelect: () => void;
    onToggleSelectAll: () => void;
    onPlayTrack: (track: Track) => void;
    onAddToQueue: () => void;
    onOpenPlaylistModal: () => void;
    onShareSelected: () => void;
    onDeleteSelected: () => void;
    onWebFilesAdded: () => Promise<void>;
}

// Subcomponente memoizado para la lista de 1300+ canciones con índice tipo libro y carga perezosa segura
const SongsListPane: React.FC<SongsListPaneProps> = React.memo(
    ({
        tracks,
        sortBy,
        selectedIds,
        currentTrackId,
        isPlaying,
        refreshing,
        onRefresh,
        fgColor,
        mutedColor,
        isLightText,
        onToggleSelect,
        onClearSelect,
        onToggleSelectAll,
        onPlayTrack,
        onAddToQueue,
        onOpenPlaylistModal,
        onShareSelected,
        onDeleteSelected,
        onWebFilesAdded,
    }) => {
        const { t, language } = useI18n();
        const listRef = useRef<FlatList<SongsListItem>>(null);
        const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
        const hasSelectionRef = useRef(selectedIds.length > 0);
        hasSelectionRef.current = selectedIds.length > 0;

        const fastScrollMode = getFastScrollMode(sortBy);
        const [viewportHeight, setViewportHeight] = useState<number>(0);
        const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
        const isScrubbingRef = useRef<boolean>(false);
        const scrollProgressAnim = useRef(new Animated.Value(0)).current;

        const extraData = useMemo(
            () => ({ selectedSet, currentTrackId, isPlaying, isLightText }),
            [selectedSet, currentTrackId, isPlaying, isLightText]
        );

        // Construye filas (separadores de mes + pistas), offsets exactos en píxeles y anclas del índice rápido
        const { listItems, itemOffsets, totalContentHeight, anchors } = useMemo(() => {
            const items: SongsListItem[] = [];
            const offsets: number[] = [];
            let cursor = 0;

            if (fastScrollMode === 'time') {
                const fullMonths = FULL_MONTHS_BY_LANGUAGE[language] ?? FULL_MONTHS_BY_LANGUAGE.en;
                const shortMonths = SHORT_MONTHS_BY_LANGUAGE[language] ?? SHORT_MONTHS_BY_LANGUAGE.en;
                const unknownDateLabel = t('songs.unknownDate');

                interface MonthGroupMeta {
                    key: string;
                    railLabel: string;
                    calloutTitle: string;
                    startOffset: number;
                    endOffset: number;
                    count: number;
                    headerItemIndex: number;
                }

                const groups: MonthGroupMeta[] = [];
                let currentGroupKey: string | null = null;
                let activeGroup: MonthGroupMeta | null = null;

                for (let i = 0; i < tracks.length; i++) {
                    const track = tracks[i];
                    const ms = normalizeTimestampMs(track.creationTime);
                    let monthKey: string;
                    let fullLabel: string;
                    let railLabel: string;

                    if (ms > 0) {
                        const date = new Date(ms);
                        const y = date.getFullYear();
                        const m = date.getMonth();
                        monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
                        fullLabel = `${fullMonths[m]} ${y}`;
                        railLabel = shortMonths[m];
                    } else {
                        monthKey = 'unknown';
                        fullLabel = unknownDateLabel;
                        railLabel = '—';
                    }

                    if (monthKey !== currentGroupKey) {
                        if (activeGroup) {
                            activeGroup.endOffset = cursor;
                        }
                        currentGroupKey = monthKey;
                        const headerItemIndex = items.length;
                        items.push({
                            type: 'header',
                            key: `month_hdr_${monthKey}`,
                            label: fullLabel,
                            count: 0,
                        });
                        offsets.push(cursor);
                        activeGroup = {
                            key: monthKey,
                            railLabel,
                            calloutTitle: fullLabel,
                            startOffset: cursor,
                            endOffset: cursor + MONTH_HEADER_HEIGHT,
                            count: 0,
                            headerItemIndex,
                        };
                        groups.push(activeGroup);
                        cursor += MONTH_HEADER_HEIGHT;
                    }

                    items.push({ type: 'track', key: track.id, track });
                    offsets.push(cursor);
                    cursor += SONG_CARD_HEIGHT;

                    if (activeGroup) {
                        activeGroup.count += 1;
                        activeGroup.endOffset = cursor;
                    }
                }

                const builtAnchors: FastScrollAnchor[] = groups.map((g) => {
                    const unit = g.count === 1 ? t('common.songSingular') : t('common.songPlural');
                    const hdrItem = items[g.headerItemIndex];
                    if (hdrItem && hdrItem.type === 'header') {
                        hdrItem.count = g.count;
                    }
                    return {
                        key: g.key,
                        railLabel: g.railLabel,
                        calloutTitle: g.calloutTitle,
                        calloutSubtitle: `${g.count} ${unit}`,
                        startOffset: g.startOffset,
                        endOffset: g.endOffset,
                        hasItems: true,
                        fallbackOffset: g.startOffset,
                    };
                });

                return {
                    listItems: items,
                    itemOffsets: offsets,
                    totalContentHeight: cursor,
                    anchors: builtAnchors,
                };
            }

            // Modos alfabético y otros: solo filas de canciones (sin separadores de mes)
            for (let i = 0; i < tracks.length; i++) {
                items.push({ type: 'track', key: tracks[i].id, track: tracks[i] });
                offsets.push(cursor);
                cursor += SONG_CARD_HEIGHT;
            }

            if (fastScrollMode === 'alpha') {
                const isDesc = sortBy === 'title_desc' || sortBy === 'artist_desc';
                const useArtist = sortBy === 'artist_asc' || sortBy === 'artist_desc';
                const baseAlphabet = getAlphabetForLanguage(language);
                const orderedAlphabet = isDesc ? [...baseAlphabet].reverse() : [...baseAlphabet];

                const bucketRange = new Map<string, { start: number; end: number }>();
                for (let i = 0; i < tracks.length; i++) {
                    const field = useArtist ? tracks[i].artist : tracks[i].title;
                    const bucket = getAlphaBucket(field, language);
                    const startPx = offsets[i];
                    const endPx = startPx + SONG_CARD_HEIGHT;
                    const existing = bucketRange.get(bucket);
                    if (!existing) {
                        bucketRange.set(bucket, { start: startPx, end: endPx });
                    } else {
                        existing.end = endPx;
                    }
                }

                // Asigna fallbackOffset al vecino más cercano para letras sin canciones
                let lastKnownOffset = 0;
                const builtAnchors: FastScrollAnchor[] = orderedAlphabet.map((letter) => {
                    const range = bucketRange.get(letter);
                    if (range) {
                        lastKnownOffset = range.start;
                        return {
                            key: `alpha_${letter}`,
                            railLabel: letter,
                            calloutTitle: letter,
                            startOffset: range.start,
                            endOffset: range.end,
                            hasItems: true,
                            fallbackOffset: range.start,
                        };
                    }
                    return {
                        key: `alpha_${letter}`,
                        railLabel: letter,
                        calloutTitle: letter,
                        startOffset: lastKnownOffset,
                        endOffset: lastKnownOffset,
                        hasItems: false,
                        fallbackOffset: lastKnownOffset,
                    };
                });

                return {
                    listItems: items,
                    itemOffsets: offsets,
                    totalContentHeight: cursor,
                    anchors: builtAnchors,
                };
            }

            return {
                listItems: items,
                itemOffsets: offsets,
                totalContentHeight: cursor,
                anchors: [] as FastScrollAnchor[],
            };
        }, [tracks, fastScrollMode, sortBy, language, t]);

        // Reinicia la posición visual de la píldora al cambiar de criterio de ordenamiento
        useEffect(() => {
            scrollProgressAnim.setValue(0);
            listRef.current?.scrollToOffset({ offset: 0, animated: false });
        }, [sortBy, scrollProgressAnim]);

        const anchorsRef = useRef<FastScrollAnchor[]>(anchors);
        anchorsRef.current = anchors;
        const maxScrollOffsetRef = useRef<number>(0);
        maxScrollOffsetRef.current = Math.max(0, totalContentHeight - viewportHeight);

        const handlePress = useCallback(
            (selected: Track) => {
                if (hasSelectionRef.current) {
                    onToggleSelect(selected.id);
                } else {
                    onPlayTrack(selected);
                }
            },
            [onToggleSelect, onPlayTrack]
        );

        const handleSelectCard = useCallback(
            (selected: Track) => {
                onToggleSelect(selected.id);
            },
            [onToggleSelect]
        );

        const renderItem = useCallback(
            ({ item }: { item: SongsListItem }) => {
                if (item.type === 'header') {
                    return (
                        <MonthDividerRow
                            label={item.label}
                            isLightText={isLightText}
                            fgColor={fgColor}
                            mutedColor={mutedColor}
                        />
                    );
                }
                const isCurrent = currentTrackId === item.track.id;
                return (
                    <SongCard
                        track={item.track}
                        selected={selectedSet.has(item.track.id)}
                        isCurrentTrack={isCurrent}
                        isPlaying={isCurrent && isPlaying}
                        onPress={handlePress}
                        onLongPress={handleSelectCard}
                        onArtworkPress={handleSelectCard}
                    />
                );
            },
            [selectedSet, currentTrackId, isPlaying, isLightText, fgColor, mutedColor, handlePress, handleSelectCard]
        );

        const getItemLayout = useCallback(
            (_: ArrayLike<SongsListItem> | null | undefined, index: number) => {
                const item = listItems[index];
                const length = item?.type === 'header' ? MONTH_HEADER_HEIGHT : SONG_CARD_HEIGHT;
                const offset = itemOffsets[index] ?? index * SONG_CARD_HEIGHT;
                return { length, offset, index };
            },
            [listItems, itemOffsets]
        );

        // Salta al desplazamiento exacto incluso si las canciones de esa zona aún no fueron renderizadas por lazy loading
        const handleScrubToOffset = useCallback((offset: number) => {
            listRef.current?.scrollToOffset({ offset, animated: false });
        }, []);

        const handleScrubStateChange = useCallback((scrubbing: boolean) => {
            isScrubbingRef.current = scrubbing;
            setIsScrubbing(scrubbing);
        }, []);

        const handleListScroll = useCallback(
            (e: NativeSyntheticEvent<NativeScrollEvent>) => {
                if (fastScrollMode === 'none' || isScrubbingRef.current) return;
                const y = e.nativeEvent.contentOffset.y;
                const progress = offsetToRailProgress(
                    y,
                    anchorsRef.current,
                    maxScrollOffsetRef.current
                );
                scrollProgressAnim.setValue(progress);
            },
            [fastScrollMode, scrollProgressAnim]
        );

        return (
            <View style={{ flex: 1 }}>
                <SelectionActionBar
                    selectedCount={selectedIds.length}
                    totalCount={tracks.length}
                    onClear={onClearSelect}
                    onToggleSelectAll={onToggleSelectAll}
                    onAddToQueue={onAddToQueue}
                    onAddToPlaylist={onOpenPlaylistModal}
                    onShare={onShareSelected}
                    onDelete={onDeleteSelected}
                />

                <View
                    style={{ flex: 1 }}
                    onLayout={(e) => {
                        const h = e.nativeEvent.layout.height;
                        if (h > 0 && Math.abs(h - viewportHeight) > 1) {
                            setViewportHeight(h);
                        }
                    }}
                >
                    <FlatList
                        ref={listRef}
                        data={listItems}
                        keyExtractor={(item) => item.key}
                        extraData={extraData}
                        getItemLayout={getItemLayout}
                        scrollEnabled={!isScrubbing}
                        showsVerticalScrollIndicator={fastScrollMode === 'none'}
                        scrollEventThrottle={16}
                        onScroll={handleListScroll}
                        initialNumToRender={16}
                        maxToRenderPerBatch={12}
                        updateCellsBatchingPeriod={30}
                        windowSize={7}
                        contentContainerStyle={[
                            tracks.length === 0 ? { flexGrow: 1 } : undefined,
                            fastScrollMode !== 'none' && tracks.length > 0
                                ? { paddingRight: 32 }
                                : undefined,
                        ]}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={onRefresh}
                                colors={['#38BDF8', '#1E3A8A']}
                                tintColor="#38BDF8"
                                progressBackgroundColor="#111827"
                            />
                        }
                        renderItem={renderItem}
                        ListEmptyComponent={
                            <View style={styles.centered}>
                                <Text style={[styles.statusText, { color: mutedColor }]}>
                                    {Platform.OS === 'web'
                                        ? t('songs.emptyWeb')
                                        : t('songs.emptyDevice')}
                                </Text>
                                {Platform.OS === 'web' && (
                                    <TouchableOpacity
                                        style={styles.retryButton}
                                        onPress={async () => {
                                            const added = await pickWebAudioFiles();
                                            if (added > 0) await onWebFilesAdded();
                                        }}
                                    >
                                        <Text style={styles.retryText}>{t('songs.loadLocalWeb')}</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        }
                    />

                    {fastScrollMode !== 'none' && tracks.length > 0 && (
                        <FastScrollPill
                            mode={fastScrollMode}
                            anchors={anchors}
                            totalContentHeight={totalContentHeight}
                            viewportHeight={viewportHeight}
                            scrollProgressAnim={scrollProgressAnim}
                            onScrubToOffset={handleScrubToOffset}
                            onScrubStateChange={handleScrubStateChange}
                            isLightText={isLightText}
                            fgColor={fgColor}
                            mutedColor={mutedColor}
                        />
                    )}
                </View>
            </View>
        );
    }
);

export const SongsScreen: React.FC = () => {
    const { width: screenWidth } = useWindowDimensions();
    const [activeIndex, setActiveIndex] = useState<number>(DEFAULT_TAB_INDEX);
    const [visitedTabs, setVisitedTabs] = useState<Record<number, boolean>>({
        [DEFAULT_TAB_INDEX]: true,
    });
    const [tracks, setTracks] = useState<Track[]>([]);
    const [sortBy, setSortBy] = useState<SortOption>('date_desc');
    const [loading, setLoading] = useState<boolean>(true);
    const [refreshingLibrary, setRefreshingLibrary] = useState<boolean>(false);
    const [permissionDenied, setPermissionDenied] = useState<boolean>(false);
    const [libraryVersion, setLibraryVersion] = useState<number>(0);
    const [videoRefreshSignal, setVideoRefreshSignal] = useState<number>(0);

    const { fgColor, mutedColor, isLightText } = useTheme();
    const { t, language, localeTag } = useI18n();
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [scanStatus, setScanStatus] = useState<string>(t('songs.checkingPermissions'));
    const [searchOpen, setSearchOpen] = useState(false);
    const [sortOpen, setSortOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);

    const { currentTrack, isPlaying, playTrack, addToQueue } = usePlayer();
    const [playerOpen, setPlayerOpen] = useState(false);

    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
    const refreshingRef = useRef<boolean>(false);

    // Aplica el ordenamiento coherente con el idioma actual (incluye Ñ en español y meses exactos)
    const sortedTracks = useMemo(
        () => sortTracksInMemory(tracks, sortBy, language, localeTag),
        [tracks, sortBy, language, localeTag]
    );

    const tracksRef = useRef<Track[]>(sortedTracks);
    tracksRef.current = sortedTracks;
    const selectedIdsRef = useRef<string[]>(selectedIds);
    selectedIdsRef.current = selectedIds;

    const pagerRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
    const tabsScrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
    const initialAlignedRef = useRef<boolean>(false);
    const scrollX = useRef(new Animated.Value(DEFAULT_TAB_INDEX * screenWidth)).current;
    const [tabLayouts, setTabLayouts] = useState<Record<number, { x: number; width: number }>>({});

    const toggleSelect = useCallback((id: string) => {
        setSelectedIds((prev) =>
            prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
        );
    }, []);

    const clearSelection = useCallback(() => {
        setSelectedIds((prev) => (prev.length === 0 ? prev : []));
    }, []);

    const toggleSelectAll = useCallback(() => {
        setSelectedIds((prev) =>
            prev.length >= tracksRef.current.length ? [] : tracksRef.current.map((t) => t.id)
        );
    }, []);

    const openPlayer = useCallback(() => setPlayerOpen(true), []);
    const closePlayer = useCallback(() => setPlayerOpen(false), []);
    const bumpLibraryVersion = useCallback(() => setLibraryVersion((v) => v + 1), []);

    const handlePlayFromSongs = useCallback(
        (selected: Track) => {
            playTrack(selected, tracksRef.current);
            setPlayerOpen(true);
        },
        [playTrack]
    );

    // Sale del modo selección al pulsar el botón físico Atrás en Android
    useEffect(() => {
        if (selectedIds.length === 0) return;
        const sub = BackHandler.addEventListener('hardwareBackPress', () => {
            setSelectedIds([]);
            return true;
        });
        return () => sub.remove();
    }, [selectedIds.length]);

    // Refresca la lista visible desde SQLite y notifica a pestañas secundarias
    const refreshTracks = useCallback(async () => {
        const list = await getVisibleTracks(sortBy);
        setTracks(list);
        setLibraryVersion((v) => v + 1);
    }, [sortBy]);

    // Enriquecimiento progresivo con pausas cortas para no saturar SQLite ni el hilo JS en 1300+ pistas
    const enrichMetadataInBackground = useCallback(async (list: Track[]) => {
        const pending = list.filter((t) => !t.artworkUri && t.artist === 'Artista desconocido');
        for (let i = 0; i < pending.length; i += 12) {
            const batch = pending.slice(i, i + 12);
            const updates = await Promise.all(
                batch.map(async (track) => {
                    try {
                        const tags = await readTrackTags(track.uri, track.id);
                        if (!tags) return null;
                        const updated: Track = {
                            ...track,
                            title: tags.title || track.title,
                            artist: tags.artist || track.artist,
                            album: tags.album || track.album,
                            artworkUri: tags.artworkUri ?? null,
                            dominantColor: tags.dominantColor ?? null,
                        };
                        await updateTrackMetadata(track.id, updated);
                        return updated;
                    } catch {
                        return null;
                    }
                })
            );

            const validMap = new Map(updates.filter(Boolean).map((u) => [u!.id, u!]));
            if (validMap.size > 0) {
                setTracks((prev) => prev.map((item) => validMap.get(item.id) ?? item));
            }
            // Cede el hilo entre lotes para mantener 60fps durante navegación
            await new Promise((r) => setTimeout(r, 80));
        }
    }, []);

    const loadLibrary = useCallback(
        async (currentSort: SortOption, fromUserAction = false) => {
            setLoading(true);
            setErrorMessage(null);
            setScanStatus(t('songs.checkingPermissions'));
            try {
                const perm = await requestAudioPermission(fromUserAction);
                if (!perm.granted) {
                    setPermissionDenied(true);
                    return;
                }
                setPermissionDenied(false);
                setScanStatus(t('songs.scanningLocal'));
                await scanLocalAudioLibrary((msg) => setScanStatus(msg));
                setScanStatus(t('songs.loadingLibrary'));
                const list = await getVisibleTracks(currentSort);
                setTracks(list);
                setLibraryVersion((v) => v + 1);
                enrichMetadataInBackground(list).catch(() => { });
            } catch (error: any) {
                setErrorMessage(error?.message ?? String(error));
                setPermissionDenied(true);
            } finally {
                setLoading(false);
            }
        },
        [enrichMetadataInBackground, t]
    );

    const initialLoadedRef = useRef<boolean>(false);
    useEffect(() => {
        if (initialLoadedRef.current) return;
        initialLoadedRef.current = true;
        loadLibrary(sortBy);
    }, [loadLibrary, sortBy]);

    // Inserta únicamente la canción recién descargada sin recargar toda la lista ni mostrar pantalla de carga
    const handleDownloadCompleted = useCallback(
        async (info: CompletedDownloadInfo) => {
            if (info.mediaType === 'video') {
                setVideoRefreshSignal((v) => v + 1);
                return;
            }
            try {
                const currentList = tracksRef.current;
                const existingIds = new Set(currentList.map((t) => t.id));
                const existingUris = new Set(currentList.map((t) => t.uri));
                const existingFilenames = new Set(currentList.map((t) => t.filename.toLowerCase()));

                let addedTrack = await upsertSingleDownloadedAudio({
                    filePath: info.filePath,
                    fileName: info.fileName,
                    title: info.title,
                    thumbnail: info.thumbnail,
                    existingIds,
                    existingUris,
                    existingFilenames,
                });

                if (!addedTrack) return;

                // Intenta enriquecer inmediatamente las etiquetas ID3/carátula solo de esta canción nueva
                try {
                    const tags = await readTrackTags(addedTrack.uri, addedTrack.id);
                    if (tags) {
                        addedTrack = {
                            ...addedTrack,
                            title: tags.title || addedTrack.title,
                            artist: tags.artist || addedTrack.artist,
                            album: tags.album || addedTrack.album,
                            artworkUri: tags.artworkUri ?? addedTrack.artworkUri,
                            dominantColor: tags.dominantColor ?? addedTrack.dominantColor,
                        };
                        await updateTrackMetadata(addedTrack.id, addedTrack);
                    }
                } catch { }

                const finalTrack = addedTrack;
                setTracks((prev) => {
                    if (
                        prev.some(
                            (t) =>
                                t.id === finalTrack.id ||
                                t.uri === finalTrack.uri ||
                                t.filename.toLowerCase() === finalTrack.filename.toLowerCase()
                        )
                    ) {
                        return prev;
                    }
                    return sortTracksInMemory([finalTrack, ...prev], sortBy, language, localeTag);
                });
                setLibraryVersion((v) => v + 1);
            } catch { }
        },
        [sortBy, language, localeTag]
    );

    // Pull-to-refresh incremental rápido: conserva las canciones actuales y agrega solo las faltantes del dispositivo
    const handleIncrementalAudioRefresh = useCallback(async () => {
        if (refreshingRef.current) return;
        refreshingRef.current = true;
        setRefreshingLibrary(true);
        try {
            const currentList = tracksRef.current;
            const existingIds = new Set(currentList.map((t) => t.id));
            const existingUris = new Set(currentList.map((t) => t.uri));
            const existingFilenames = new Set(currentList.map((t) => t.filename.toLowerCase()));

            const missingTracks = await scanMissingAudioTracks(
                existingIds,
                existingUris,
                existingFilenames
            );

            if (missingTracks.length > 0) {
                setTracks((prev) => {
                    const prevIds = new Set(prev.map((t) => t.id));
                    const prevUris = new Set(prev.map((t) => t.uri));
                    const uniqueNew = missingTracks.filter(
                        (t) => !prevIds.has(t.id) && !prevUris.has(t.uri)
                    );
                    if (uniqueNew.length === 0) return prev;
                    return sortTracksInMemory([...uniqueNew, ...prev], sortBy, language, localeTag);
                });
                setLibraryVersion((v) => v + 1);
                // Enriquece metadatos únicamente de las canciones recién agregadas
                enrichMetadataInBackground(missingTracks).catch(() => { });
            } else {
                setLibraryVersion((v) => v + 1);
            }
        } catch {
        } finally {
            refreshingRef.current = false;
            setRefreshingLibrary(false);
        }
    }, [sortBy, language, localeTag, enrichMetadataInBackground]);

    // Mantiene centrada la pestaña activa en la barra horizontal superior
    const syncTabBarScroll = useCallback(
        (index: number) => {
            const layout = tabLayouts[index];
            if (!layout || !tabsScrollRef.current) return;
            const targetX = Math.max(0, layout.x - screenWidth / 2 + layout.width / 2);
            tabsScrollRef.current.scrollTo({ x: targetX, animated: true });
        },
        [tabLayouts, screenWidth]
    );

    // Alinea inicialmente el paginador en Canciones (índice 1) cuando termina de cargar la biblioteca
    useEffect(() => {
        if (loading || permissionDenied || initialAlignedRef.current || screenWidth <= 0) return;
        initialAlignedRef.current = true;
        const initialOffset = DEFAULT_TAB_INDEX * screenWidth;
        scrollX.setValue(initialOffset);
        requestAnimationFrame(() => {
            pagerRef.current?.scrollTo({ x: initialOffset, animated: false });
        });
    }, [loading, permissionDenied, screenWidth, scrollX]);

    // Cambia de sección disparando primero el scroll nativo sin bloquear el hilo JS
    const goToTab = useCallback(
        (index: number) => {
            if (index === activeIndex) return;
            pagerRef.current?.scrollTo({ x: index * screenWidth, animated: true });
            syncTabBarScroll(index);

            // En web scrollTo animado no siempre dispara eventos intermedios de scroll
            if (Platform.OS === 'web') {
                Animated.timing(scrollX, {
                    toValue: index * screenWidth,
                    duration: 240,
                    useNativeDriver: true,
                }).start();
            }

            if (selectedIdsRef.current.length > 0) {
                setSelectedIds([]);
            }
            setActiveIndex(index);
            // Monta pestañas no visitadas en el siguiente frame para que el scroll nativo arranque sin trabas
            requestAnimationFrame(() => {
                setVisitedTabs((prev) => (prev[index] ? prev : { ...prev, [index]: true }));
            });
        },
        [activeIndex, screenWidth, syncTabBarScroll, scrollX]
    );

    // Sincroniza pestaña activa al terminar el gesto de swipe horizontal
    const handlePagerMomentumEnd = useCallback(
        (e: NativeSyntheticEvent<NativeScrollEvent>) => {
            const nextIdx = Math.round(e.nativeEvent.contentOffset.x / Math.max(1, screenWidth));
            if (nextIdx >= 0 && nextIdx < TABS.length && nextIdx !== activeIndex) {
                if (selectedIdsRef.current.length > 0) {
                    setSelectedIds([]);
                }
                setActiveIndex(nextIdx);
                setVisitedTabs((prev) => (prev[nextIdx] ? prev : { ...prev, [nextIdx]: true }));
                syncTabBarScroll(nextIdx);
            }
        },
        [screenWidth, activeIndex, syncTabBarScroll]
    );

    // Monta preventivamente las pestañas vecinas al iniciar un deslizamiento
    const handlePagerScrollBegin = useCallback(() => {
        setVisitedTabs((prev) => {
            const left = activeIndex > 0 ? activeIndex - 1 : activeIndex;
            const right = activeIndex < TABS.length - 1 ? activeIndex + 1 : activeIndex;
            if (prev[left] && prev[right]) return prev;
            return { ...prev, [left]: true, [right]: true };
        });
    }, [activeIndex]);

    const handleAddToQueueSelected = useCallback(() => {
        const idSet = new Set(selectedIdsRef.current);
        const picked = tracksRef.current.filter((item) => idSet.has(item.id));
        if (picked.length === 0) return;
        addToQueue(picked);
        setSelectedIds([]);
        Alert.alert(
            t('songs.queueUpdatedTitle'),
            t('songs.queueUpdatedBody', { count: picked.length })
        );
    }, [addToQueue, t]);

    const handleOpenPlaylistModal = useCallback(() => setPlaylistModalOpen(true), []);

    const handleShareSelected = useCallback(async () => {
        const idSet = new Set(selectedIdsRef.current);
        const picked = tracksRef.current.filter((item) => idSet.has(item.id));
        if (picked.length === 0) return;
        if (!(await Sharing.isAvailableAsync())) {
            Alert.alert(t('common.share'), t('songs.shareUnavailable'));
            return;
        }
        // expo-sharing comparte un archivo a la vez en Android
        if (picked.length > 1) {
            Alert.alert(
                t('common.share'),
                t('songs.shareSingleAndroid', { title: picked[0].title }),
                [
                    { text: t('common.cancel'), style: 'cancel' },
                    {
                        text: t('common.share'),
                        onPress: async () => {
                            const uri = picked[0].uri;
                            setSelectedIds([]);
                            await Sharing.shareAsync(uri);
                        },
                    },
                ]
            );
            return;
        }
        const uri = picked[0].uri;
        setSelectedIds([]);
        await Sharing.shareAsync(uri);
    }, [t]);

    const handleDeleteSelected = useCallback(() => {
        const idsToDelete = [...selectedIdsRef.current];
        if (idsToDelete.length === 0) return;
        Alert.alert(
            t('songs.moveToTrashTitle'),
            t('songs.moveToTrashConfirm', {
                count: idsToDelete.length,
                unit:
                    idsToDelete.length === 1
                        ? t('common.songSingular')
                        : t('common.songPlural'),
            }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('songs.moveToTrashTitle'),
                    style: 'destructive',
                    onPress: () => {
                        // Desactiva el selector y quita las pistas de la UI al instante
                        const idSet = new Set(idsToDelete);
                        setSelectedIds([]);
                        setTracks((prev) => prev.filter((item) => !idSet.has(item.id)));
                        softDeleteTracks(idsToDelete)
                            .then(() => setLibraryVersion((v) => v + 1))
                            .catch(() => { });
                    },
                },
            ]
        );
    }, [t]);

    // Evento de scroll 100% en hilo nativo UI para la barra blanca deslizante
    const onPagerScroll = useMemo(
        () =>
            Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
                useNativeDriver: true,
            }),
        [scrollX]
    );

    // Barra blanca deslizante acelerada por GPU (translateX + scaleX con useNativeDriver: true)
    const indicatorStyle = useMemo(() => {
        const allMeasured = TABS.every((_, idx) => Boolean(tabLayouts[idx]));
        if (!allMeasured) return null;

        const inputRange = TABS.map((_, idx) => idx * Math.max(1, screenWidth));
        const translateX = scrollX.interpolate({
            inputRange,
            outputRange: TABS.map(
                (_, idx) => tabLayouts[idx].x + tabLayouts[idx].width / 2 - INDICATOR_BASE_WIDTH / 2
            ),
            extrapolate: 'clamp',
        });
        const scaleX = scrollX.interpolate({
            inputRange,
            outputRange: TABS.map((_, idx) => Math.max(0.1, tabLayouts[idx].width / INDICATOR_BASE_WIDTH)),
            extrapolate: 'clamp',
        });

        return {
            backgroundColor: fgColor,
            width: INDICATOR_BASE_WIDTH,
            transform: [{ translateX }, { scaleX }],
        };
    }, [tabLayouts, screenWidth, scrollX, fgColor]);

    return (
        <SafeAreaView style={styles.safeArea} edges={['top']}>
            {/* Fila superior del Header */}
            <View style={styles.headerTop}>
                <View style={styles.brandRow}>
                    <Image source={require('../../../assets/images/logo.png')} style={styles.logo} />
                    <Text style={[styles.brandTitle, { color: fgColor }]}>Snow Beats</Text>
                </View>

                <View style={styles.headerActions}>
                    <TouchableOpacity style={styles.iconButton} onPress={() => setSearchOpen(true)}>
                        <Search size={21} color={fgColor} />
                    </TouchableOpacity>

                    <TouchableOpacity style={styles.iconButton} onPress={() => setSortOpen(true)}>
                        <ArrowUpDown size={21} color={fgColor} />
                    </TouchableOpacity>

                    <TouchableOpacity style={styles.iconButton} onPress={() => setSettingsOpen(true)}>
                        <Settings size={21} color={fgColor} />
                    </TouchableOpacity>
                </View>
            </View>

            {/* Segunda fila del Header: 6 pestañas con indicador blanco deslizante en GPU */}
            <View style={styles.tabsWrapper}>
                <ScrollView
                    ref={tabsScrollRef}
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.tabsContent}
                >
                    <View style={styles.tabsInnerRow}>
                        {TABS.map((tab, idx) => {
                            const isActive = activeIndex === idx;
                            return (
                                <TouchableOpacity
                                    key={tab.key}
                                    style={styles.tabItem}
                                    onLayout={(e) => {
                                        const { x, width } = e.nativeEvent.layout;
                                        setTabLayouts((prev) => {
                                            const curr = prev[idx];
                                            if (curr && curr.x === x && curr.width === width) return prev;
                                            return { ...prev, [idx]: { x, width } };
                                        });
                                    }}
                                    onPress={() => goToTab(idx)}
                                >
                                    <Text
                                        style={[
                                            styles.tabText,
                                            { color: isActive ? fgColor : mutedColor },
                                        ]}
                                    >
                                        {t(tab.labelKey)}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}

                        {indicatorStyle && (
                            <Animated.View
                                pointerEvents="none"
                                style={[styles.tabIndicator, indicatorStyle]}
                            />
                        )}
                    </View>
                </ScrollView>
            </View>

            {/* Contenido principal con swipe horizontal entre las 6 secciones */}
            {loading ? (
                <View style={styles.centered}>
                    <ActivityIndicator size="large" color={fgColor} />
                    <Text style={[styles.statusText, { color: mutedColor }]}>{scanStatus}</Text>
                </View>
            ) : permissionDenied ? (
                <View style={styles.centered}>
                    <Text style={[styles.statusText, { color: mutedColor }]}>
                        {errorMessage
                            ? `${t('common.error')}: ${errorMessage}`
                            : t('songs.permissionRequired')}
                    </Text>
                    <TouchableOpacity style={styles.retryButton} onPress={() => loadLibrary(sortBy, true)}>
                        <Text style={styles.retryText}>{t('songs.grantPermission')}</Text>
                    </TouchableOpacity>
                </View>
            ) : (
                <Animated.ScrollView
                    ref={pagerRef}
                    horizontal
                    pagingEnabled
                    bounces={false}
                    contentOffset={{ x: DEFAULT_TAB_INDEX * screenWidth, y: 0 }}
                    showsHorizontalScrollIndicator={false}
                    scrollEventThrottle={16}
                    onScrollBeginDrag={handlePagerScrollBegin}
                    onMomentumScrollEnd={handlePagerMomentumEnd}
                    onScroll={onPagerScroll}
                    style={{ flex: 1 }}
                >
                    {/* Página 0 (a la izquierda de Canciones): Descargas con yt-dlp */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[0] && (
                            <DownloadsTab
                                isActive={activeIndex === 0}
                                onDownloadCompleted={handleDownloadCompleted}
                            />
                        )}
                    </View>

                    {/* Página 1 (por defecto): Canciones */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        <SongsListPane
                            tracks={sortedTracks}
                            sortBy={sortBy}
                            selectedIds={selectedIds}
                            currentTrackId={currentTrack?.id ?? null}
                            isPlaying={isPlaying}
                            refreshing={refreshingLibrary}
                            onRefresh={handleIncrementalAudioRefresh}
                            fgColor={fgColor}
                            mutedColor={mutedColor}
                            isLightText={isLightText}
                            onToggleSelect={toggleSelect}
                            onClearSelect={clearSelection}
                            onToggleSelectAll={toggleSelectAll}
                            onPlayTrack={handlePlayFromSongs}
                            onAddToQueue={handleAddToQueueSelected}
                            onOpenPlaylistModal={handleOpenPlaylistModal}
                            onShareSelected={handleShareSelected}
                            onDeleteSelected={handleDeleteSelected}
                            onWebFilesAdded={refreshTracks}
                        />
                    </View>

                    {/* Página 2: Playlists */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[2] && (
                            <PlaylistsTab
                                onOpenPlayer={openPlayer}
                                refreshKey={libraryVersion}
                                refreshing={refreshingLibrary}
                                onRefresh={handleIncrementalAudioRefresh}
                            />
                        )}
                    </View>

                    {/* Página 3: Carpetas */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[3] && (
                            <FoldersTab
                                tracks={tracks}
                                onOpenPlayer={openPlayer}
                                onLibraryChanged={refreshTracks}
                                refreshKey={libraryVersion}
                                refreshing={refreshingLibrary}
                                onRefresh={handleIncrementalAudioRefresh}
                            />
                        )}
                    </View>

                    {/* Página 4: Artistas */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[4] && (
                            <ArtistsTab
                                tracks={tracks}
                                onOpenPlayer={openPlayer}
                                onLibraryChanged={refreshTracks}
                                refreshing={refreshingLibrary}
                                onRefresh={handleIncrementalAudioRefresh}
                            />
                        )}
                    </View>

                    {/* Página 5: Álbumes */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[5] && (
                            <AlbumsTab
                                tracks={tracks}
                                onOpenPlayer={openPlayer}
                                onLibraryChanged={refreshTracks}
                                refreshing={refreshingLibrary}
                                onRefresh={handleIncrementalAudioRefresh}
                            />
                        )}
                    </View>

                    {/* Página 6: Videos */}
                    <View style={{ width: screenWidth, flex: 1 }}>
                        {visitedTabs[6] && <VideosTab refreshSignal={videoRefreshSignal} />}
                    </View>
                </Animated.ScrollView>
            )}

            <AddToPlaylistModal
                visible={playlistModalOpen}
                trackIds={selectedIds}
                onClose={() => setPlaylistModalOpen(false)}
                onAdded={() => {
                    setSelectedIds([]);
                    bumpLibraryVersion();
                }}
            />
            <SortModal
                visible={sortOpen}
                currentSort={sortBy}
                onSelect={setSortBy}
                onClose={() => setSortOpen(false)}
            />
            <SearchModal
                visible={searchOpen}
                tracks={tracks}
                onClose={() => setSearchOpen(false)}
                onSelectTrack={handlePlayFromSongs}
            />
            <SettingsModal
                visible={settingsOpen}
                onClose={() => {
                    setSettingsOpen(false);
                    refreshTracks();
                }}
                onOpenPlayer={openPlayer}
            />
            <MiniPlayer onExpand={openPlayer} />
            <FullPlayerModal
                visible={playerOpen}
                onClose={closePlayer}
                onPlaylistUpdated={bumpLibraryVersion}
                onTrackMutated={refreshTracks}
            />
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    safeArea: {
        flex: 1,
        backgroundColor: 'transparent',
    },
    headerTop: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    brandRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    logo: {
        width: 30,
        height: 30,
        borderRadius: 6,
        marginRight: 10,
    },
    brandTitle: {
        color: '#FFFFFF',
        fontSize: 20,
        fontWeight: '700',
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    iconButton: {
        padding: 8,
        marginLeft: 4,
    },
    tabsWrapper: {
        borderBottomWidth: 1,
        borderBottomColor: 'rgba(156,163,175,0.2)',
    },
    tabsContent: {
        paddingHorizontal: 12,
    },
    tabsInnerRow: {
        flexDirection: 'row',
        position: 'relative',
    },
    tabItem: {
        paddingHorizontal: 14,
        paddingVertical: 10,
    },
    tabIndicator: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        height: 2.5,
        borderRadius: 2,
    },
    tabText: {
        color: 'rgba(255, 255, 255, 0.6)',
        fontSize: 14,
        fontWeight: '600',
    },
    centered: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    statusText: {
        color: 'rgba(255, 255, 255, 0.75)',
        marginTop: 12,
        textAlign: 'center',
    },
    retryButton: {
        marginTop: 16,
        backgroundColor: '#FFFFFF',
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: 8,
    },
    retryText: {
        color: '#000000',
        fontWeight: '700',
    },
    monthDividerRow: {
        height: MONTH_HEADER_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 14,
        paddingRight: 10,
        gap: 10,
    },
    monthTabBadge: {
        paddingHorizontal: 10,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
    },
    monthTabText: {
        fontSize: 11.5,
        fontWeight: '700',
        letterSpacing: 0.2,
    },
    monthDividerLine: {
        flex: 1,
        height: 1,
    },
});