declare module 'custom_typings' {
    import * as vscode from 'vscode';

    export type TSortValue = "name" | "ext" | "size" | "ctime" | "mtime";

    export type TViewMode = "grid" | "list" | "recursive";

    export type TImage = {
        id: string, // hash256(uri.toString())
        uri: vscode.Uri,
        name: string, // file name, e.g. "image.jpg"
        ext: string, // file extension in upper case, e.g. "JPG"
        size: number,
        mtime: number,
        ctime: number,
        status: "" | "refresh",
    };

    export type TSubfolder = {
        id: string, // hash256(uri.toString())
        uri: vscode.Uri,
        name: string,
        mtime: number,
        ctime: number,
    };

    export type TFolder = {
        uri: vscode.Uri,
        path: string, // decoded uri.path
        name: string, // display name of the folder itself
        images: TImage[],
        subfolders: TSubfolder[],
    };

    /** A folder section in the recursive (grouped) view. */
    export type TImageGroup = {
        id: string, // hash256(folderUri.toString())
        uri: vscode.Uri,
        path: string,
        name: string,
        images: TImage[],
    };
}
