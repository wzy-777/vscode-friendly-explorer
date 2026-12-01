import * as vscode from 'vscode';
import { TImage, TImageGroup, TSortValue, TSubfolder } from 'custom_typings';

export default class CustomSorter {
    sortType: Array<string>;
    comparator: (a: string, b: string) => number;
    valueName: TSortValue;
    ascending: boolean;

    private initComparator(configName: string = "sorting.byPathOptions") {
        const config = vscode.workspace.getConfiguration(configName);
        const options = Object.fromEntries(this.sortType.map(key => [key, config.get(key)]));
        return (a: string, b: string) => {
            return a.localeCompare(b, undefined, options);
        };
    }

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
     * type they stay in name ascending order. Images are sorted by `valueName`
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
        const images = [...contents.images].sort(this.getImageComparator(byName));
        return { folders, images };
    }

    /**
     * Sort the recursive (grouped) view: groups by path ascending, images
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
        return [...groups]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map(group => ({
                ...group,
                images: [...group.images].sort(this.getImageComparator(byName)),
            }));
    }

    private getFolderComparator(byName: (a: TSubfolder, b: TSubfolder) => number) {
        const sign = this.ascending ? +1 : -1;
        switch (this.valueName) {
            case "mtime":
                return (a: TSubfolder, b: TSubfolder) => (sign * (a.mtime - b.mtime)) || byName(a, b);
            case "ctime":
                return (a: TSubfolder, b: TSubfolder) => (sign * (a.ctime - b.ctime)) || byName(a, b);
            case "name":
                return (a: TSubfolder, b: TSubfolder) => sign * this.comparator(a.name, b.name);
            default: // "ext" and "size" are not meaningful for folders
                return byName;
        }
    }

    private getImageComparator(byName: (a: TImage, b: TImage) => number) {
        const sign = this.ascending ? +1 : -1;
        let primary: (a: TImage, b: TImage) => number;
        switch (this.valueName) {
            case "ext":
                primary = (a, b) => this.comparator(a.ext, b.ext);
                break;
            case "size":
                primary = (a, b) => a.size - b.size;
                break;
            case "ctime":
                primary = (a, b) => a.ctime - b.ctime;
                break;
            case "mtime":
                primary = (a, b) => a.mtime - b.mtime;
                break;
            default: // "name"
                primary = byName;
        }
        return (a: TImage, b: TImage) => (sign * primary(a, b)) || byName(a, b);
    }
}
