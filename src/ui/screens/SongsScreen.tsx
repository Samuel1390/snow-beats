import React, { startTransition, useEffect, useState, useCallback, useMemo, useRef } from 'react';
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
    FastScrollAssistItem,
    FastScrollMode,
    FastScrollPill,
    FastScrollPillHandle,
    FastScrollSection,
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
import {
    buildFastSortKey,
    getLanguageAlphabet,
    getTrackIndexLetter,
    getTrackMonthBucket,
    LanguageCode,
    normalizeTrackTimestampMs,
    TranslationKey,
    useI18n,
} from '../../i18n';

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

type SongsListRow =
    | {
          type: 'month_header';
          id: string;
          key: string;
          label: string;
          shortLabel: string;
      }
    | {
          type: 'track';
          id: string;
          track: Track;
      };

const songsRowKeyExtractor = (item: SongsListRow) => item.id;

// Ordenamiento ultrarrápido O(N log N) con transformación Schwartzian (sin Intl.Collator/localeCompare en Hermes)
function sortTracksInMemory(list: Track[], sortBy: SortOption, language: LanguageCode): Track[] {
    const len = list.length;
    if (len <= 1) return [...list];

    switch (sortBy) {
        case 'date_desc': {
            const keyed = new Array<{ t: Track; ts: number }>(len);
            for (let i = 0; i < len; i++) {
                const t = list[i];
                keyed[i] = { t, ts: normalizeTrackTimestampMs(t.creationTime) };
            }
            keyed.sort((a, b) => b.ts - a.ts);
            return keyed.map((k) => k.t);
        }
        case 'date_asc': {
            const keyed = new Array<{ t: Track; ts: number }>(len);
            for (let i = 0; i < len; i++) {
                const t = list[i];
                keyed[i] = { t, ts: normalizeTrackTimestampMs(t.creationTime) };
            }
            keyed.sort((a, b) => a.ts - b.ts);
            return keyed.map((k) => k.t);
        }
        case 'most_played': {
            const copy = [...list];
            copy.sort((a, b) => b.playCount - a.playCount);
            return copy;
        }
        case 'title_asc':
        case 'title_desc': {
            const dir = sortBy === 'title_asc' ? 1 : -1;
            const keyed = new Array<{ t: Track; k: string }>(len);
            for (let i = 0; i < len; i++) {
                const t = list[i];
                keyed[i] = { t, k: buildFastSortKey(t.title, language) };
            }
            keyed.sort((a, b) => (a.k < b.k ? -dir : a.k > b.k ? dir : 0));
            return keyed.map((x) => x.t);
        }
        case 'artist_asc':
        case 'artist_desc': {
            const dir = sortBy === 'artist_asc' ? 1 : -1;
            const keyed = new Array<{ t: Track; a: string; ti: string }>(len);
            for (let i = 0; i < len; i++) {
                const t = list[i];
                keyed[i] = {
                    t,
                    a: buildFastSortKey(t.artist, language),
                    ti: buildFastSortKey(t.title, language),
                };
            }
            keyed.sort((x, y) => {
                if (x.a !== y.a) return x.a < y.a ? -dir : dir;
                return x.ti < y.ti ? -1 : x.ti > y.ti ? 1 : 0;
            });
            return keyed.map((x) => x.t);
        }
        case 'duration_asc': {
            const copy = [...list];
            copy.sort((a, b) => a.duration - b.duration);
            return copy;
        }
        case 'duration_desc': {
            const copy = [...list];
            copy.sort((a, b) => b.duration - a.duration);
            return copy;
        }
        default:
            return [...list];
    }
}

function getFastScrollMode(sortBy: SortOption): FastScrollMode {
    if (sortBy === 'date_desc' || sortBy === 'date_asc') return 'date';
    if (
        sortBy === 'title_asc' ||
        sortBy === 'title_desc' ||
        sortBy === 'artist_asc' ||
        sortBy === 'artist_desc'
    ) {
        return 'alphabet';
    }
    return 'none';
}

interface SongsListPaneProps {
    tracks: Track[];
    sortBy: SortOption;
    language: LanguageCode;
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
    onFastScrollDragChange: (dragging: boolean) => void;
}

// Subcomponente memoizado para la lista de 1300+ canciones: lazy-loading con offsets O(1) para saltar incluso a pistas sin renderizar
const SongsListPane: React.FC<SongsListPaneProps> = React.memo(
    ({
        tracks,
        sortBy,
        language,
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
        onFastScrollDragChange,
    }) => {
        const { t } = useI18n();
        const listRef = useRef<FlatList<SongsListRow>>(null);
        const fastScrollRef = useRef<FastScrollPillHandle>(null);
        const [viewportHeight, setViewportHeight] = useState<number>(0);

        const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
        const hasSelectionRef = useRef(selectedIds.length > 0);
        hasSelectionRef.current = selectedIds.length > 0;
        const fastScrollMode = getFastScrollMode(sortBy);

        // Al cambiar de criterio de ordenamiento, vuelve limpiamente al inicio de la lista y reinicia la píldora
        const prevSortRef = useRef<SortOption>(sortBy);
        useEffect(() => {
            if (prevSortRef.current !== sortBy) {
                prevSortRef.current = sortBy;
                listRef.current?.scrollToOffset({ offset: 0, animated: false });
                fastScrollRef.current?.syncScrollOffset(0);
            }
        }, [sortBy]);

        const extraData = useMemo(
            () => ({ selectedSet, currentTrackId, isPlaying, isLightText }),
            [selectedSet, currentTrackId, isPlaying, isLightText]
        );

        // Precalcula filas, pestañas separadoras de mes, offsets exactos O(1) e índices para la píldora arrastrable
        const { rows, rowOffsets, rowLengths, totalHeight, sections, assistItems } = useMemo(() => {
            const builtRows: SongsListRow[] = [];
            const offsets: number[] = [];
            const lengths: number[] = [];
            const builtSections: FastScrollSection[] = [];
            let cursorY = 0;

            if (fastScrollMode === 'date') {
                let lastMonthKey: string | null = null;
                for (let i = 0; i < tracks.length; i++) {
                    const tr = tracks[i];
                    const bucket = getTrackMonthBucket(tr.creationTime, language);
                    if (bucket.key !== lastMonthKey) {
                        lastMonthKey = bucket.key;
                        const headerRowIdx = builtRows.length;
                        builtRows.push({
                            type: 'month_header',
                            id: `mh_${bucket.key}_${headerRowIdx}`,
                            key: bucket.key,
                            label: bucket.label,
                            shortLabel: bucket.shortLabel,
                        });
                        offsets.push(cursorY);
                        lengths.push(MONTH_HEADER_HEIGHT);
                        builtSections.push({
                            key: bucket.key,
                            label: bucket.label,
                            shortLabel: bucket.shortLabel,
                            offset: cursorY,
                            rowIndex: headerRowIdx,
                        });
                        cursorY += MONTH_HEADER_HEIGHT;
                    }
                    builtRows.push({
                        type: 'track',
                        id: tr.id,
                        track: tr,
                    });
                    offsets.push(cursorY);
                    lengths.push(SONG_CARD_HEIGHT);
                    cursorY += SONG_CARD_HEIGHT;
                }

                // Muestra asistencia de los meses presentes en el carril derecho (máximo 12 etiquetas uniformes para evitar solapamiento)
                let builtAssist: FastScrollAssistItem[] = [];
                if (builtSections.length <= 12) {
                    builtAssist = builtSections.map((s) => ({
                        key: s.key,
                        label: s.label,
                        shortLabel: s.shortLabel,
                        targetOffset: s.offset,
                        hasItems: true,
                    }));
                } else {
                    const maxSlots = 12;
                    for (let slot = 0; slot < maxSlots; slot++) {
                        const secIdx = Math.round(
                            (slot * (builtSections.length - 1)) / (maxSlots - 1)
                        );
                        const s = builtSections[secIdx];
                        builtAssist.push({
                            key: `${s.key}_${slot}`,
                            label: s.label,
                            shortLabel: s.shortLabel,
                            targetOffset: s.offset,
                            hasItems: true,
                        });
                    }
                }

                return {
                    rows: builtRows,
                    rowOffsets: offsets,
                    rowLengths: lengths,
                    totalHeight: cursorY,
                    sections: builtSections,
                    assistItems: builtAssist,
                };
            }

            // Modos alfabéticos y demás modos: filas planas de canciones con offsets exactos O(1)
            const firstOffsetByLetter = new Map<string, { offset: number; rowIndex: number }>();
            const useArtist = sortBy === 'artist_asc' || sortBy === 'artist_desc';

            for (let i = 0; i < tracks.length; i++) {
                const tr = tracks[i];
                if (fastScrollMode === 'alphabet') {
                    const sourceText = useArtist ? tr.artist : tr.title;
                    const letter = getTrackIndexLetter(sourceText, language);
                    if (!firstOffsetByLetter.has(letter)) {
                        firstOffsetByLetter.set(letter, { offset: cursorY, rowIndex: i });
                    }
                }
                builtRows.push({
                    type: 'track',
                    id: tr.id,
                    track: tr,
                });
                offsets.push(cursorY);
                lengths.push(SONG_CARD_HEIGHT);
                cursorY += SONG_CARD_HEIGHT;
            }

            if (fastScrollMode === 'alphabet') {
                const baseAlphabet = [...getLanguageAlphabet(language)];
                const isDesc = sortBy === 'title_desc' || sortBy === 'artist_desc';
                const orderedAlphabet = isDesc ? baseAlphabet.reverse() : baseAlphabet;

                // Construye secciones ordenadas existentes y asistencia completa del alfabeto del idioma
                let lastKnownOffset = 0;
                const firstExistingLetter = orderedAlphabet.find((ch) =>
                    firstOffsetByLetter.has(ch)
                );
                if (firstExistingLetter) {
                    lastKnownOffset = firstOffsetByLetter.get(firstExistingLetter)!.offset;
                }

                const builtAssist: FastScrollAssistItem[] = orderedAlphabet.map((ch) => {
                    const hit = firstOffsetByLetter.get(ch);
                    if (hit) {
                        lastKnownOffset = hit.offset;
                        builtSections.push({
                            key: ch,
                            label: ch,
                            shortLabel: ch,
                            offset: hit.offset,
                            rowIndex: hit.rowIndex,
                        });
                        return {
                            key: ch,
                            label: ch,
                            shortLabel: ch,
                            targetOffset: hit.offset,
                            hasItems: true,
                        };
                    }
                    return {
                        key: ch,
                        label: ch,
                        shortLabel: ch,
                        targetOffset: lastKnownOffset,
                        hasItems: false,
                    };
                });

                return {
                    rows: builtRows,
                    rowOffsets: offsets,
                    rowLengths: lengths,
                    totalHeight: cursorY,
                    sections: builtSections,
                    assistItems: builtAssist,
                };
            }

            return {
                rows: builtRows,
                rowOffsets: offsets,
                rowLengths: lengths,
                totalHeight: cursorY,
                sections: [] as FastScrollSection[],
                assistItems: [] as FastScrollAssistItem[],
            };
        }, [tracks, sortBy, language, fastScrollMode]);

        const maxScrollOffset = useMemo(
            () => Math.max(0, totalHeight - viewportHeight),
            [totalHeight, viewportHeight]
        );

        // Callbacks estables para que React.memo en SongCard evite re-renderizar filas intactas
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

        const monthTabBg = isLightText ? 'rgba(255, 255, 255, 0.14)' : 'rgba(17, 17, 17, 0.09)';
        const monthTabBorder = isLightText ? 'rgba(255, 255, 255, 0.22)' : 'rgba(17, 17, 17, 0.16)';
        const monthLineColor = isLightText ? 'rgba(255, 255, 255, 0.14)' : 'rgba(17, 17, 17, 0.12)';

        const renderItem = useCallback(
            ({ item }: { item: SongsListRow }) => {
                if (item.type === 'month_header') {
                    return (
                        <View style={styles.monthHeaderRow}>
                            <View
                                style={[
                                    styles.monthHeaderTab,
                                    {
                                        backgroundColor: monthTabBg,
                                        borderColor: monthTabBorder,
                                    },
                                ]}
                            >
                                <Text
                                    style={[styles.monthHeaderText, { color: fgColor }]}
                                    numberOfLines={1}
                                >
                                    {item.label}
                                </Text>
                            </View>
                            <View
                                style={[
                                    styles.monthHeaderDivider,
                                    { backgroundColor: monthLineColor },
                                ]}
                            />
                        </View>
                    );
                }

                const track = item.track;
                const isCurrent = currentTrackId === track.id;
                return (
                    <SongCard
                        track={track}
                        selected={selectedSet.has(track.id)}
                        isCurrentTrack={isCurrent}
                        isPlaying={isCurrent && isPlaying}
                        onPress={handlePress}
                        onLongPress={handleSelectCard}
                        onArtworkPress={handleSelectCard}
                    />
                );
            },
            [
                selectedSet,
                currentTrackId,
                isPlaying,
                handlePress,
                handleSelectCard,
                fgColor,
                monthTabBg,
                monthTabBorder,
                monthLineColor,
            ]
        );

        const getItemLayout = useCallback(
            (_: ArrayLike<SongsListRow> | null | undefined, index: number) => ({
                length: rowLengths[index] ?? SONG_CARD_HEIGHT,
                offset: rowOffsets[index] ?? SONG_CARD_HEIGHT * index,
                index,
            }),
            [rowLengths, rowOffsets]
        );

        // Salto instantáneo por offset exacto: ubica cualquier canción aunque aún no esté renderizada por lazy loading
        const handleJumpToOffset = useCallback((offset: number) => {
            listRef.current?.scrollToOffset({
                offset: Math.max(0, offset),
                animated: false,
            });
        }, []);

        const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
            fastScrollRef.current?.syncScrollOffset(e.nativeEvent.contentOffset.y);
        }, []);

        const handleScrollToIndexFailed = useCallback(
            (info: { index: number }) => {
                const offset = rowOffsets[info.index] ?? info.index * SONG_CARD_HEIGHT;
                listRef.current?.scrollToOffset({ offset, animated: false });
            },
            [rowOffsets]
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
                        if (h > 0 && h !== viewportHeight) {
                            setViewportHeight(h);
                        }
                    }}
                >
                    <FlatList
                        ref={listRef}
                        data={rows}
                        keyExtractor={songsRowKeyExtractor}
                        extraData={extraData}
                        getItemLayout={getItemLayout}
                        onScrollToIndexFailed={handleScrollToIndexFailed}
                        onScroll={handleScroll}
                        scrollEventThrottle={16}
                        showsVerticalScrollIndicator={fastScrollMode === 'none'}
                        removeClippedSubviews={Platform.OS === 'android'}
                        initialNumToRender={12}
                        maxToRenderPerBatch={8}
                        updateCellsBatchingPeriod={40}
                        windowSize={3}
                        contentContainerStyle={
                            rows.length === 0
                                ? { flexGrow: 1 }
                                : fastScrollMode !== 'none'
                                    ? { paddingRight: 28, paddingBottom: 16 }
                                    : { paddingBottom: 16 }
                        }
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
                                        <Text style={styles.retryText}>
                                            {t('songs.loadLocalWeb')}
                                        </Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        }
                    />

                    {/* Píldora arrastrable de búsqueda rápida: solo visible para orden por tiempo o alfabético */}
                    <FastScrollPill
                        ref={fastScrollRef}
                        mode={fastScrollMode}
                        sections={sections}
                        assistItems={assistItems}
                        maxScrollOffset={maxScrollOffset}
                        isLightText={isLightText}
                        onJumpToOffset={handleJumpToOffset}
                        onDragStateChange={onFastScrollDragChange}
                    />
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
    const { t, language } = useI18n();
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [scanStatus, setScanStatus] = useState<string>(t('songs.checkingPermissions'));
    const [searchOpen, setSearchOpen] = useState(false);
    const [sortOpen, setSortOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [isFastScrolling, setIsFastScrolling] = useState(false);

    const { currentTrack, isPlaying, playTrack, addToQueue } = usePlayer();
    const [playerOpen, setPlayerOpen] = useState(false);

    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [playlistModalOpen, setPlaylistModalOpen] = useState(false);
    const refreshingRef = useRef<boolean>(false);

    // Mantiene la biblioteca ordenada instantáneamente (<3ms) sin bloquear el hilo JS
    const sortedTracks = useMemo(
        () => sortTracksInMemory(tracks, sortBy, language),
        [tracks, sortBy, language]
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
    const closeSortModal = useCallback(() => setSortOpen(false), []);
    const closeSearchModal = useCallback(() => setSearchOpen(false), []);
    const closePlaylistModal = useCallback(() => setPlaylistModalOpen(false), []);
    const bumpLibraryVersion = useCallback(() => setLibraryVersion((v) => v + 1), []);
    const handleSelectSort = useCallback((nextSort: SortOption) => {
        startTransition(() => {
            setSortBy(nextSort);
        });
    }, []);
    const handlePlaylistAdded = useCallback(() => {
        setSelectedIds([]);
        setLibraryVersion((v) => v + 1);
    }, []);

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

    const closeSettingsModal = useCallback(() => {
        setSettingsOpen(false);
        refreshTracks().catch(() => { });
    }, [refreshTracks]);

    // Enriquecimiento progresivo con arranque diferido y ráfagas agrupadas para no congelar nunca la UI ni botones del header
    const enrichMetadataInBackground = useCallback(async (list: Track[]) => {
        const pending = list.filter((t) => !t.artworkUri && t.artist === 'Artista desconocido');
        if (pending.length === 0) return;

        // Espera a que el primer pintado e interacciones iniciales terminen con fluidez
        await new Promise((r) => setTimeout(r, 650));

        const bufferedUpdates = new Map<string, Track>();
        const flushBuffer = () => {
            if (bufferedUpdates.size === 0) return;
            const snapshot = new Map(bufferedUpdates);
            bufferedUpdates.clear();
            setTracks((prev) => {
                let changed = false;
                const next = prev.map((item) => {
                    const hit = snapshot.get(item.id);
                    if (!hit) return item;
                    changed = true;
                    return hit;
                });
                return changed ? next : prev;
            });
        };

        for (let i = 0; i < pending.length; i += 6) {
            const batch = pending.slice(i, i + 6);
            const updates = await Promise.all(
                batch.map(async (track) => {
                    try {
                        const tags = await readTrackTags(track.uri, track.id);
                        if (!tags) return null;
                        const nextTitle = tags.title || track.title;
                        const nextArtist = tags.artist || track.artist;
                        const nextAlbum = tags.album || track.album;
                        const nextArt = tags.artworkUri ?? null;
                        const nextDom = tags.dominantColor ?? null;
                        if (
                            nextTitle === track.title &&
                            nextArtist === track.artist &&
                            nextAlbum === track.album &&
                            nextArt === track.artworkUri &&
                            nextDom === track.dominantColor
                        ) {
                            return null;
                        }
                        const updated: Track = {
                            ...track,
                            title: nextTitle,
                            artist: nextArtist,
                            album: nextAlbum,
                            artworkUri: nextArt,
                            dominantColor: nextDom,
                        };
                        await updateTrackMetadata(track.id, updated);
                        return updated;
                    } catch {
                        return null;
                    }
                })
            );

            for (const u of updates) {
                if (u) bufferedUpdates.set(u.id, u);
            }

            // Vuelca en pantalla cada 30 cambios acumulados para evitar re-renders continuos cada 80ms
            if (bufferedUpdates.size >= 30) {
                flushBuffer();
            }

            // Cede el hilo JS generosamente para mantener 60fps en botones, scroll y modales
            await new Promise((r) => setTimeout(r, 140));
        }

        flushBuffer();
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

                // Carga inmediata desde caché SQLite para arranque instantáneo sin congelar la UI
                const cached = await getVisibleTracks(currentSort);
                if (cached.length > 0) {
                    setTracks(cached);
                    setLibraryVersion((v) => v + 1);
                    setLoading(false);

                    // Sincroniza audios nuevos en segundo plano sin bloquear el arranque ni los botones del header
                    setTimeout(async () => {
                        try {
                            const existingIds = new Set(cached.map((tr) => tr.id));
                            const existingUris = new Set(cached.map((tr) => tr.uri));
                            const existingFilenames = new Set(
                                cached.map((tr) => tr.filename.toLowerCase())
                            );
                            const missing = await scanMissingAudioTracks(
                                existingIds,
                                existingUris,
                                existingFilenames
                            );
                            if (missing.length > 0) {
                                setTracks((prev) => {
                                    const prevIds = new Set(prev.map((tr) => tr.id));
                                    const prevUris = new Set(prev.map((tr) => tr.uri));
                                    const uniqueNew = missing.filter(
                                        (tr) => !prevIds.has(tr.id) && !prevUris.has(tr.uri)
                                    );
                                    return uniqueNew.length > 0 ? [...uniqueNew, ...prev] : prev;
                                });
                                setLibraryVersion((v) => v + 1);
                                enrichMetadataInBackground(missing).catch(() => { });
                            }
                            enrichMetadataInBackground(cached).catch(() => { });
                        } catch { }
                    }, 900);
                    return;
                }

                // Primer arranque (BD vacía): escaneo completo inicial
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

    // Escanea la biblioteca local solo al montar (los cambios de ordenamiento se aplican al instante en memoria)
    const initialLoadRef = useRef<boolean>(false);
    useEffect(() => {
        if (initialLoadRef.current) return;
        initialLoadRef.current = true;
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
                    return [finalTrack, ...prev];
                });
                setLibraryVersion((v) => v + 1);
            } catch { }
        },
        []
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
                    return [...uniqueNew, ...prev];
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
    }, [enrichMetadataInBackground]);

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
                    scrollEnabled={!isFastScrolling}
                    bounces={false}
                    contentOffset={{ x: DEFAULT_TAB_INDEX * screenWidth, y: 0 }}
                    showsHorizontalScrollIndicator={false}
                    scrollEventThrottle={16}
                    onScrollBeginDrag={handlePagerScrollBegin}
                    onMomentumScrollEnd={handlePagerMomentumEnd}
                    onScroll={onPagerScroll}
                    style={{ flex: 1 }}
                >
                    {/* Página 0 (a la izquierda de Canciones): Descargas exclusivas de YouTube con yt-dlp */}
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
                            language={language}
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
                            onFastScrollDragChange={setIsFastScrolling}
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
                onClose={closePlaylistModal}
                onAdded={handlePlaylistAdded}
            />
            <SortModal
                visible={sortOpen}
                currentSort={sortBy}
                onSelect={handleSelectSort}
                onClose={closeSortModal}
            />
            <SearchModal
                visible={searchOpen}
                tracks={tracks}
                onClose={closeSearchModal}
                onSelectTrack={handlePlayFromSongs}
            />
            <SettingsModal
                visible={settingsOpen}
                onClose={closeSettingsModal}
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
    monthHeaderRow: {
        height: MONTH_HEADER_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 16,
        paddingRight: 10,
        gap: 10,
    },
    monthHeaderTab: {
        paddingHorizontal: 10,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
    },
    monthHeaderText: {
        fontSize: 11.5,
        fontWeight: '700',
        letterSpacing: 0.25,
    },
    monthHeaderDivider: {
        flex: 1,
        height: StyleSheet.hairlineWidth,
    },
});