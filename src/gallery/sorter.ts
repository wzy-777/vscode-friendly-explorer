import * as vscode from 'vscode';
import { TImage, TImageGroup, TSortValue, TSubfolder } from 'custom_typings';

export default class CustomSorter {
    sortType: Array<string>;
    comparator: (a: string, b: string) => number;
    valueName: TSortValue;
    ascending: boolean;

    private initComparator(configName: string = "sorting.byPathOptions") {
        const config = vscode.workspace.getConfiguration(configName);
        const options: Record<string, unknown> = {};
        for (const key of this.sortType) {
            const value = config.get(key);
            if (value !== null && value !== undefined) { options[key] = value; }
        }
        // Intl.Collator is equivalent to localeCompare but builds the ICU
        // collation once instead of on every comparison.
        const collator = new Intl.Collator(undefined, options as Intl.CollatorOptions);
        return (a: string, b: string) => collator.compare(a, b);
    }

    /**
     * Entries whose size/time metadata has not loaded yet sort last, so the
     * order stays stable while stats stream in.
     */
    private compareStats(a: { statsLoaded: boolean }, b: { statsLoaded: boolean }) {
        if (a.statsLoaded === b.statsLoaded) { return 0; }
        return a.statsLoaded ? -1 : 1;
    }

    /** Same ordering as the argument-less localeCompare(), built once. */
    private readonly pathComparator = new Intl.Collator();

    constructor() {
        this.sortType = [
            "localeMatcher",
            "sensitivity",
            "ignorePunctuation",
            "numeric",
            "caseFirst",
            "collation",
        ];
        this.comparator = this.initComparator();
        this.valueName = "name";
        this.ascending = true;
    }

    /**
     * Sort the contents of a single folder.
     *
     * Subfolders always come first. They follow the active column when it is
     * meaningful for folders (name, modified time, created time); for size and
     * type they stay in name ascending order. Files are sorted by `valueName`
     * in the requested direction; ties are broken by name in ascending order
     * so the result is deterministic.
     */
    public sort(
        contents: { folders: TSubfolder[], images: TImage[] },
        valueName?: TSortValue,
        ascending?: boolean,
    ) {
        this.valueName = valueName ?? this.valueName;
        this.ascending = ascending ?? this.ascending;

        const byName = (a: { name: string }, b: { name: string }) => this.comparator(a.name, b.name);
        const folders = [...contents.folders].sort(this.getFolderComparator(byName));
        const images = [...contents.images].sort(this.getFileComparator(byName));
        return { folders, images };
    }

    /**
     * Sort the recursive (grouped) view: groups by path ascending, files
     * within each group by the active column.
     */
    public sortRecursive(
        groups: TImageGroup[],
        valueName?: TSortValue,
        ascending?: boolean,
    ) {
        this.valueName = valueName ?? this.valueName;
        this.ascending = ascending ?? this.ascending;

        const byName = (a: { name: string }, b: { name: string }) => this.comparator(a.name, b.name);
        const ordered = [...groups];
        // readRecursiveGroups() already returns groups in path order, so only
        // pay for the sort when a caller hands us a shuffled array.
        let isOrdered = true;
        for (let i = 1; i < ordered.length; i++) {
            if (this.pathComparator.compare(ordered[i - 1].path, ordered[i].path) > 0) {
                isOrdered = false;
                break;
            }
        }
        if (!isOrdered) {
            ordered.sort((a, b) => this.pathComparator.compare(a.path, b.path));
        }
        return ordered.map(group => {
            // Keep the group object identity: folder metadata is applied
            // asynchronously by id, and cloning here would orphan stat
            // results that arrive while an in-flight sort replaces the
            // array (the bars would lose Modified/Created for the rest of
            // the generation).
            group.images = [...group.images].sort(this.getFileComparator(byName));
            return group;
        });
    }

    private getFolderComparator(byName: (a: TSubfolder, b: TSubfolder) => number) {
        const sign = this.ascending ? +1 : -1;
        switch (this.valueName) {
            case "mtime":
                return (a: TSubfolder, b: TSubfolder) =>
                    this.compareStats(a, b) || (sign * (a.mtime - b.mtime)) || byName(a, b);
            case "ctime":
                return (a: TSubfolder, b: TSubfolder) =>
                    this.compareStats(a, b) || (sign * (a.ctime - b.ctime)) || byName(a, b);
            case "name":
                return (a: TSubfolder, b: TSubfolder) => sign * this.comparator(a.name, b.name);
            default: // "ext" and "size" are not meaningful for folders
                return byName;
        }
    }

    private getFileComparator(byName: (a: TImage, b: TImage) => number) {
        const sign = this.ascending ? +1 : -1;
        switch (this.valueName) {
            case "ext":
                return (a: TImage, b: TImage) => (sign * this.comparator(a.ext, b.ext)) || byName(a, b);
            case "size":
                return (a: TImage, b: TImage) =>
                    this.compareStats(a, b) || (sign * (a.size - b.size)) || byName(a, b);
            case "ctime":
                return (a: TImage, b: TImage) =>
                    this.compareStats(a, b) || (sign * (a.ctime - b.ctime)) || byName(a, b);
            case "mtime":
                return (a: TImage, b: TImage) =>
                    this.compareStats(a, b) || (sign * (a.mtime - b.mtime)) || byName(a, b);
            default: // "name"
                return (a: TImage, b: TImage) => (sign * byName(a, b)) || byName(a, b);
        }
    }
}
