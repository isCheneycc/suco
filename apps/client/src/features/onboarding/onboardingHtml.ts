// Builds the self-contained local HTML document for the 3-step onboarding WebView.
// Zero remote resources, strict CSP, nonce-authenticated minimal postMessage bridge,
// preserving the exact eclipse/reflection canvas, 3-mode demo, and ready-row particle visuals.
import { escapeScriptJson, type OnboardingWebState } from "../../stores/onboarding.ts";

const SVG_SPRITES = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<symbol id="su" viewBox="173 315 679 375"><g fill="currentColor"><path fill-rule="evenodd" d="M543.2 618.7Q547.9 618.4 550.7 616.7Q553.5 615.0 577.7 589.2Q602.0 563.5 631.2 534.2Q660.5 505.0 663.8 499.8Q667.1 494.6 668.1 490.1Q669.0 485.5 668.2 480.8Q667.4 476.1 664.7 471.8Q662.0 467.5 658.9 465.1Q655.9 462.6 645.8 456.2Q635.6 449.9 626.4 445.1Q617.2 440.3 605.3 435.7Q593.5 431.0 572.5 425.7Q551.5 420.4 546.3 421.5Q541.1 422.6 537.3 424.8Q533.6 427.1 530.0 432.5Q526.5 438.0 525.8 441.3Q525.0 444.5 525.1 525.4Q525.2 606.3 527.1 609.9Q529.1 613.4 531.5 615.5Q534.0 617.5 536.3 618.2Q538.6 618.9 543.2 618.7ZM484.4 618.5Q489.9 618.4 493.9 615.4Q497.9 612.4 499.4 608.9Q500.9 605.4 500.9 523.5Q500.9 441.6 499.8 438.2Q498.8 434.7 495.6 430.9Q492.4 427.1 488.7 424.8Q484.9 422.6 480.3 421.4Q475.6 420.3 464.3 422.4Q453.0 424.5 440.8 427.8Q428.5 431.0 417.4 435.4Q406.4 439.9 395.9 445.4Q385.4 450.9 375.1 457.6Q364.9 464.4 362.0 467.5Q359.1 470.6 356.7 475.2Q354.4 479.9 354.2 485.1Q354.1 490.4 355.7 494.8Q357.2 499.3 361.4 504.1Q365.5 509.0 384.8 527.7Q404.0 546.5 406.5 549.5Q409.0 552.5 440.3 583.7Q471.5 615.0 472.9 616.1Q474.4 617.1 476.6 617.9Q478.8 618.7 484.4 618.5ZM823.8 685.7Q828.0 685.5 831.7 684.2Q835.5 683.0 839.4 679.4Q843.4 675.9 845.1 672.1Q846.8 668.3 847.4 662.5Q847.9 656.6 846.4 642.6Q844.8 628.7 842.2 616.3Q839.7 603.8 835.8 590.7Q832.0 577.5 826.1 562.4Q820.1 547.4 815.5 537.5Q810.8 527.7 800.4 510.6Q790.0 493.5 779.0 479.0Q767.9 464.6 762.5 458.5Q757.0 452.5 751.7 447.3Q746.4 442.1 743.0 440.5Q739.5 439.0 733.5 438.5Q727.6 438.1 723.7 439.2Q719.8 440.3 717.0 443.0Q714.1 445.6 711.5 449.5Q709.0 453.5 708.5 458.5Q708.0 463.5 708.7 466.8Q709.3 470.2 711.7 473.8Q714.1 477.4 720.0 483.5Q725.9 489.6 735.9 502.1Q745.8 514.7 755.5 530.0Q765.1 545.4 770.8 556.7Q776.4 568.1 781.1 580.4Q785.7 592.8 788.2 601.8Q790.7 610.8 793.7 630.3Q796.8 649.7 797.0 657.0Q797.2 664.3 799.0 669.5Q800.9 674.6 803.7 677.8Q806.6 680.9 809.8 682.7Q813.1 684.4 816.3 685.2Q819.6 685.9 823.8 685.7ZM357.9 674.1Q437.2 674.3 440.2 674.0Q443.2 673.7 445.7 672.7Q448.3 671.8 451.5 669.0Q454.8 666.3 456.5 664.0Q458.1 661.6 459.0 658.5Q459.8 655.3 459.9 651.5Q459.9 647.6 459.2 644.8Q458.4 642.1 457.0 639.5Q455.5 637.0 398.2 579.8Q340.9 522.6 335.7 520.3Q330.5 518.0 327.0 517.5Q323.6 517.1 320.0 518.0Q316.4 518.9 311.4 521.9Q306.4 524.9 298.0 536.5Q289.7 548.2 283.8 558.8Q277.9 569.4 272.7 581.7Q267.5 594.0 263.0 608.0Q258.5 622.0 256.4 632.9Q254.2 643.7 254.9 648.8Q255.5 654.0 257.5 658.0Q259.5 662.0 264.1 666.4Q268.7 670.8 273.7 672.3Q278.6 673.9 357.9 674.1ZM201.8 683.6Q208.0 683.5 210.8 682.3Q213.6 681.1 216.0 679.5Q218.4 677.9 220.9 673.9Q223.4 669.9 224.1 667.1Q224.8 664.3 226.0 650.0Q227.2 635.7 229.3 624.3Q231.3 612.8 233.8 602.3Q236.3 591.8 241.9 575.9Q247.6 560.1 252.4 549.9Q257.2 539.7 261.7 531.7Q266.2 523.7 276.4 508.9Q286.6 494.1 298.1 481.1Q309.5 468.0 324.8 454.8Q340.1 441.6 350.9 434.4Q361.7 427.2 368.7 423.2Q375.7 419.2 386.9 413.9Q398.1 408.6 417.8 401.8Q437.6 395.1 450.7 392.2Q463.8 389.3 471.2 388.2Q478.6 387.1 484.6 386.6Q490.5 386.0 508.0 386.0Q525.5 386.0 535.8 387.2Q546.2 388.3 560.2 391.3Q574.2 394.3 581.6 396.4Q589.0 398.5 602.0 403.5Q614.9 408.6 626.1 413.9Q637.3 419.2 649.3 426.2Q661.2 433.3 665.8 434.0Q670.4 434.7 673.7 434.1Q676.9 433.4 680.1 431.6Q683.3 429.8 686.7 426.2Q690.1 422.6 691.4 419.9Q692.7 417.2 693.3 414.3Q693.9 411.4 692.3 405.6Q690.8 399.7 688.0 396.5Q685.3 393.2 673.0 385.5Q660.6 377.9 648.3 371.7Q635.9 365.6 624.1 360.9Q612.2 356.3 589.2 350.3Q566.2 344.3 554.7 342.8Q543.3 341.2 534.9 340.6Q526.5 340.0 513.5 340.0Q500.5 340.0 487.6 341.1Q474.7 342.2 465.3 343.8Q455.8 345.3 441.3 348.8Q426.8 352.3 420.7 354.2Q414.5 356.0 402.9 360.4Q391.4 364.9 377.5 371.5Q363.7 378.2 355.0 383.0Q346.4 387.9 337.5 393.5Q328.7 399.2 314.6 409.6Q300.6 420.1 290.0 429.5Q279.5 439.0 272.5 446.0Q265.5 453.0 256.6 463.6Q247.6 474.1 240.1 484.6Q232.6 495.1 223.7 509.7Q214.9 524.4 209.5 535.5Q204.2 546.7 199.3 558.8Q194.5 571.0 189.4 588.4Q184.3 605.8 181.8 619.3Q179.2 632.7 178.1 641.6Q177.1 650.6 177.1 657.0Q177.0 663.5 177.5 666.0Q178.0 668.5 179.3 671.2Q180.6 673.9 184.9 677.6Q189.1 681.4 192.4 682.6Q195.7 683.8 201.8 683.6Z"/></g><g fill="#FE8206"><path fill-rule="evenodd" d="M719.6 416.3Q721.0 416.4 755.0 404.4Q788.9 392.4 795.8 389.3Q802.6 386.1 806.6 383.6Q810.5 381.0 815.1 375.1Q819.7 369.2 821.3 363.3Q823.0 357.5 822.9 353.1Q822.8 348.7 821.8 344.7Q820.7 340.8 816.8 335.2Q812.9 329.6 806.9 325.6Q800.9 321.6 795.6 320.4Q790.3 319.2 787.4 319.1Q784.5 319.0 777.6 320.6Q770.7 322.2 767.1 324.1Q763.5 326.0 759.3 329.3Q755.0 332.5 751.6 337.1Q748.2 341.7 743.5 350.5Q738.8 359.3 729.7 380.7Q720.6 402.1 718.7 408.2Q716.8 414.4 717.5 415.3Q718.2 416.2 719.6 416.3ZM663.8 673.6Q746.0 673.5 750.6 671.1Q755.3 668.8 758.4 665.9Q761.5 663.0 763.6 659.6Q765.8 656.3 766.7 653.2Q767.7 650.2 767.8 646.4Q767.9 642.6 766.8 635.2Q765.7 627.8 762.1 614.9Q758.5 602.0 752.3 587.2Q746.2 572.3 741.5 563.5Q736.8 554.7 731.6 546.4Q726.4 538.1 720.4 530.6Q714.4 523.1 707.4 520.1Q700.3 517.2 697.1 517.3Q693.8 517.3 689.3 518.8Q684.8 520.3 680.6 523.1Q676.5 526.0 674.3 528.8Q672.0 531.5 652.3 550.8Q632.5 570.0 600.5 603.0Q568.5 636.0 566.7 639.2Q564.9 642.4 564.0 645.0Q563.2 647.7 563.3 650.9Q563.3 654.2 565.0 659.0Q566.6 663.9 570.6 667.4Q574.5 671.0 578.1 672.4Q581.7 673.8 663.8 673.6Z"/></g></symbol>
<symbol id="word" viewBox="0 0 692 166"><path fill="currentColor" d="M578.1 1.3L574.3 2.2L570.8 3.2L567.1 4.5L563.6 6.0L560.2 7.8L557.2 9.7L554.0 12.1L551.2 14.7L548.6 17.4L546.4 20.2L544.2 23.4L542.3 26.7L540.8 30.0L539.4 33.5L538.1 37.9L537.3 41.6L536.4 47.9L536.1 52.5L536.1 113.4L536.3 117.3L536.7 120.8L537.5 125.5L538.3 129.0L539.4 132.5L540.3 135.0L541.7 138.2L544.2 142.7L546.2 145.7L547.7 147.6L551.3 151.5L554.0 153.9L556.0 155.4L560.4 158.3L563.6 160.0L565.9 161.0L570.8 162.8L574.3 163.8L578.1 164.7L584.7 165.6L588.6 165.9L592.5 166.0L635.0 166.0L639.4 165.9L646.3 165.3L650.0 164.6L653.6 163.9L658.6 162.4L661.0 161.5L664.3 160.0L669.0 157.4L672.0 155.4L674.0 153.9L677.9 150.2L680.3 147.6L682.5 144.7L683.9 142.6L685.6 139.5L687.7 134.8L688.9 131.6L689.7 129.0L690.5 125.4L691.2 121.9L691.7 117.1L692.0 110.0L692.0 56.0L691.9 51.8L691.3 45.1L690.7 41.5L689.9 38.1L688.5 33.3L687.7 31.0L686.3 27.8L683.7 23.3L683.0 22.2L682.0 21.3L680.7 20.6L679.6 20.4L678.2 20.5L676.8 20.9L675.6 21.8L654.6 42.9L653.9 43.7L653.4 44.6L653.2 45.6L653.1 46.6L653.8 51.4L654.0 56.2L653.9 112.4L653.6 116.6L653.2 118.3L652.5 121.1L652.0 122.5L651.2 124.1L650.6 125.1L649.6 126.1L647.9 127.5L645.2 128.7L642.8 129.3L641.2 129.6L637.2 129.9L593.2 130.0L588.7 129.8L585.4 129.3L583.8 129.0L581.7 128.3L579.9 127.4L578.4 126.2L577.3 124.8L576.0 122.5L575.1 119.9L574.4 116.6L574.2 114.4L574.0 109.8L574.1 53.7L574.4 49.6L575.1 46.3L575.9 43.7L576.9 41.6L577.8 40.5L578.7 39.5L579.9 38.6L580.9 38.1L582.6 37.4L584.0 37.0L586.8 36.4L588.7 36.2L593.3 36.0L632.5 36.0L633.4 35.9L634.4 35.6L635.2 35.2L636.0 34.5L659.1 11.4L659.7 10.7L660.2 9.9L660.5 8.9L660.6 7.9L660.4 6.5L659.8 5.2L658.8 4.1L657.5 3.3L654.8 2.5L651.0 1.6L647.2 0.9L643.4 0.4L639.4 0.1L635.0 0.0L593.0 0.0L588.6 0.1L584.5 0.4ZM505.9 26.5L504.7 23.9L503.4 21.4L501.0 17.7L499.2 15.4L497.1 13.3L495.0 11.3L492.7 9.5L490.2 7.8L487.7 6.3L484.0 4.6L481.3 3.5L478.6 2.6L475.8 1.9L471.1 0.9L465.3 0.2L459.0 0.0L419.6 0.0L412.6 0.3L408.8 0.7L403.9 1.6L400.1 2.5L396.5 3.6L392.9 5.0L389.4 6.6L386.1 8.5L382.9 10.7L379.9 13.1L377.2 15.7L374.7 18.5L373.3 20.3L370.5 24.6L368.8 27.8L367.8 30.0L366.1 34.5L365.1 38.0L364.5 40.6L363.7 45.1L363.3 48.8L363.1 52.5L363.0 110.0L363.1 114.2L363.7 120.9L364.5 125.4L365.4 129.0L366.4 132.6L367.8 136.0L369.4 139.4L371.2 142.6L373.3 145.7L375.6 148.7L377.2 150.3L379.9 152.9L382.9 155.3L387.3 158.2L390.7 160.0L392.9 161.0L397.7 162.8L401.3 163.8L403.9 164.4L408.8 165.3L415.6 165.9L420.0 166.0L459.4 166.0L465.4 165.7L470.5 165.1L474.4 164.4L477.3 163.6L480.1 162.7L483.0 161.6L487.2 159.6L489.7 158.1L492.2 156.3L494.6 154.5L497.7 151.4L499.6 149.2L502.3 145.5L504.3 141.8L506.1 137.6L507.3 133.9L508.5 128.5L509.0 124.2L508.9 121.8L508.4 119.5L507.1 116.2L505.9 114.1L503.6 111.4L501.7 109.8L498.6 108.0L496.3 107.0L493.9 106.4L491.4 106.1L489.0 106.0L486.5 106.3L484.1 106.9L481.8 107.8L479.6 108.9L478.6 109.6L476.7 111.1L475.1 112.9L473.7 114.8L473.0 115.9L471.7 119.1L470.6 124.8L470.0 126.2L469.5 127.2L468.9 127.9L467.9 128.6L466.8 129.0L465.2 129.4L462.0 129.9L458.8 130.0L417.7 129.9L413.9 129.6L412.3 129.3L409.6 128.6L407.0 127.4L405.9 126.6L404.9 125.6L403.9 124.3L403.4 123.3L402.5 121.3L402.1 119.9L401.4 116.4L401.1 112.4L401.0 56.2L401.2 51.4L401.7 47.8L402.5 44.9L403.4 42.7L404.3 41.1L405.4 39.8L407.0 38.6L408.7 37.7L411.0 37.0L413.9 36.4L415.7 36.2L420.2 36.0L458.8 36.0L462.0 36.1L464.5 36.4L466.6 36.8L468.5 37.4L469.7 38.2L470.2 38.9L470.6 40.0L471.8 45.0L472.2 46.2L473.2 48.4L474.5 50.4L476.0 52.1L476.9 53.0L478.8 54.5L479.8 55.2L482.0 56.3L485.5 57.5L489.2 58.0L491.6 57.9L492.9 57.8L496.5 56.9L498.8 56.0L500.9 54.8L502.8 53.3L503.8 52.4L505.3 50.7L506.6 48.7L507.7 46.5L508.1 45.4L508.7 43.1L508.9 41.9L509.0 39.6L508.9 38.4L508.5 35.4L507.9 32.8L506.9 29.1ZM182.8 121.8L184.1 128.0L185.1 131.5L186.3 134.9L187.8 138.2L189.5 141.5L191.5 144.6L193.7 147.5L196.2 150.3L198.9 152.9L201.9 155.3L205.1 157.5L208.4 159.4L211.9 161.0L216.7 162.8L220.3 163.8L224.0 164.7L227.8 165.3L234.6 165.9L239.0 166.0L275.0 166.0L282.4 165.7L287.3 165.1L291.1 164.4L294.9 163.5L298.5 162.4L302.1 161.0L305.6 159.4L308.9 157.5L312.1 155.3L315.1 152.9L317.8 150.3L319.4 148.7L322.6 144.5L324.5 141.5L325.6 139.4L327.7 134.9L328.9 131.5L329.6 129.0L330.7 124.5L331.6 118.1L331.9 114.2L332.0 110.0L332.0 18.0L331.8 15.6L331.0 12.2L330.0 10.0L328.8 8.0L326.5 5.3L324.6 3.7L322.5 2.4L320.3 1.4L317.9 0.6L315.5 0.2L313.0 0.0L310.5 0.2L308.1 0.6L305.7 1.4L303.5 2.4L300.5 4.4L298.7 6.1L297.2 8.0L295.9 10.1L295.0 12.2L294.2 15.6L294.0 18.0L293.9 112.3L293.6 116.4L292.9 119.8L292.0 122.4L290.6 125.0L289.8 126.0L288.7 127.0L286.4 128.2L284.1 129.0L282.7 129.3L279.3 129.8L274.8 130.0L236.8 129.9L233.0 129.6L229.9 129.0L226.8 127.9L224.9 126.6L223.3 124.9L222.0 122.4L221.1 119.8L220.4 116.5L220.1 112.4L220.0 109.8L220.0 18.0L220.0 16.8L219.6 14.5L219.0 12.2L218.0 10.0L216.8 8.0L215.3 6.1L213.6 4.5L212.5 3.7L210.5 2.4L208.2 1.4L205.9 0.6L204.7 0.3L202.2 0.0L199.8 0.0L197.3 0.3L194.9 0.9L193.7 1.4L191.5 2.4L189.5 3.7L187.6 5.3L186.7 6.2L185.2 8.0L184.0 10.0L183.0 12.2L182.6 13.4L182.2 15.6L182.0 16.9L182.1 113.5L182.4 118.0ZM105.3 37.8L106.1 40.0L107.0 42.1L107.7 43.2L109.0 45.1L110.7 46.9L113.6 49.0L115.8 50.2L119.3 51.4L123.0 52.0L126.7 51.8L130.3 51.0L133.6 49.5L134.7 48.8L136.6 47.4L137.6 46.6L139.2 44.8L139.9 43.8L141.1 41.8L141.6 40.7L142.4 38.5L142.7 37.3L143.0 35.0L143.0 33.8L142.8 31.5L142.3 29.0L141.3 25.5L139.8 22.0L138.6 19.7L136.5 16.4L134.9 14.4L133.0 12.4L130.2 9.9L128.0 8.3L124.8 6.3L122.5 5.1L118.9 3.6L115.5 2.5L111.6 1.5L108.3 0.9L104.0 0.4L100.9 0.1L96.3 0.0L54.6 0.0L47.2 0.3L43.6 0.7L40.0 1.3L34.2 2.7L30.8 3.7L26.3 5.5L23.1 7.2L18.4 10.2L15.6 12.4L13.0 14.8L9.7 18.6L7.6 21.4L5.9 24.4L5.0 26.2L3.6 29.4L2.1 33.8L0.9 39.3L0.3 43.6L0.0 49.6L0.1 53.4L0.6 58.4L1.3 62.3L2.6 67.0L3.6 69.9L5.5 73.7L8.0 77.8L10.8 81.3L13.0 83.6L15.3 85.7L17.8 87.6L20.4 89.3L23.1 90.9L25.9 92.2L28.8 93.4L31.7 94.3L36.8 95.6L39.9 96.2L43.9 96.7L99.8 101.9L102.8 102.3L105.1 102.9L106.8 103.5L108.3 104.3L109.3 105.2L110.1 106.3L110.8 107.7L111.3 109.4L111.7 111.6L112.0 114.3L112.0 117.8L111.7 120.9L111.2 123.4L110.5 125.3L109.7 126.7L108.8 127.7L107.1 128.7L105.3 129.2L101.5 129.8L97.8 130.0L50.2 130.0L47.1 129.8L43.5 129.2L41.1 128.4L40.1 128.0L39.3 127.4L38.7 126.7L38.2 125.6L37.3 122.2L36.5 120.0L35.9 118.9L34.7 116.9L33.9 115.9L32.3 114.1L30.4 112.6L28.3 111.3L26.1 110.3L23.8 109.6L22.5 109.3L20.0 109.0L17.6 109.0L15.2 109.4L12.8 110.0L11.5 110.4L9.3 111.5L6.4 113.6L4.6 115.3L2.5 118.1L1.4 120.3L0.3 123.6L0.0 126.0L0.1 128.4L0.8 132.4L1.8 136.0L3.4 140.1L5.2 143.7L7.6 147.4L10.3 150.7L12.3 152.8L15.8 155.7L18.1 157.3L21.7 159.4L24.3 160.7L28.5 162.4L31.3 163.3L35.0 164.3L37.8 164.8L42.7 165.5L46.4 165.8L52.0 166.0L98.0 166.0L102.0 165.9L105.5 165.7L109.0 165.2L114.7 164.1L119.2 162.8L124.4 160.8L128.7 158.4L133.2 155.3L136.9 152.0L139.2 149.5L140.4 148.0L142.4 145.2L144.7 141.1L146.8 136.2L148.1 131.9L149.2 126.5L149.7 122.3L150.0 116.4L149.8 110.2L149.3 106.3L148.3 101.3L147.2 97.3L145.3 92.7L143.3 88.8L140.6 84.8L137.7 81.3L135.4 79.0L133.0 77.0L130.5 75.1L127.8 73.4L125.0 71.9L122.1 70.6L119.2 69.4L116.2 68.4L113.1 67.6L107.7 66.6L103.9 66.1L46.4 60.7L43.1 60.0L41.8 59.5L40.8 58.9L40.1 58.4L39.5 57.7L38.7 55.6L38.1 52.6L38.0 48.3L38.4 45.2L39.1 42.1L40.0 40.3L41.1 39.1L42.5 38.2L45.0 37.2L49.1 36.3L52.8 36.0L55.2 36.0L97.5 36.0L101.2 36.3L104.2 36.9L104.8 37.2Z"/></symbol>
<symbol id="a" viewBox="0 0 24 24"><path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></symbol>
<symbol id="n" viewBox="0 0 24 24">
  <defs>
    <radialGradient id="ag-green" cx="7.2" cy="8.8" r="9.4" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#34A853" stop-opacity="1"/>
      <stop offset="42%" stop-color="#34A853" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#34A853" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="ag-yellow" cx="11.4" cy="2.6" r="7.6" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FBBC05" stop-opacity="1"/>
      <stop offset="42%" stop-color="#FBBC05" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#FBBC05" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="ag-red" cx="16.5" cy="7.4" r="8.8" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#EA4335" stop-opacity="1"/>
      <stop offset="40%" stop-color="#EA4335" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="#EA4335" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="ag-blue" cx="12" cy="14.6" r="7.6" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4285F4" stop-opacity="0.9"/>
      <stop offset="55%" stop-color="#4285F4" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="#4285F4" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <path fill="#4285F4" d="M20.736 21.453C21.936 22.353 23.736 21.753 22.086 20.102C17.134 15.301 18.185 2.097 12.033 2.097C5.881 2.097 6.931 15.301 1.98 20.102C0.179 21.903 2.13 22.353 3.33 21.453C7.982 18.302 7.682 12.75 12.033 12.75C16.384 12.75 16.084 18.302 20.736 21.453Z"/>
  <path fill="url(#ag-green)" d="M20.736 21.453C21.936 22.353 23.736 21.753 22.086 20.102C17.134 15.301 18.185 2.097 12.033 2.097C5.881 2.097 6.931 15.301 1.98 20.102C0.179 21.903 2.13 22.353 3.33 21.453C7.982 18.302 7.682 12.75 12.033 12.75C16.384 12.75 16.084 18.302 20.736 21.453Z"/>
  <path fill="url(#ag-yellow)" d="M20.736 21.453C21.936 22.353 23.736 21.753 22.086 20.102C17.134 15.301 18.185 2.097 12.033 2.097C5.881 2.097 6.931 15.301 1.98 20.102C0.179 21.903 2.13 22.353 3.33 21.453C7.982 18.302 7.682 12.75 12.033 12.75C16.384 12.75 16.084 18.302 20.736 21.453Z"/>
  <path fill="url(#ag-red)" d="M20.736 21.453C21.936 22.353 23.736 21.753 22.086 20.102C17.134 15.301 18.185 2.097 12.033 2.097C5.881 2.097 6.931 15.301 1.98 20.102C0.179 21.903 2.13 22.353 3.33 21.453C7.982 18.302 7.682 12.75 12.033 12.75C16.384 12.75 16.084 18.302 20.736 21.453Z"/>
  <path fill="url(#ag-blue)" d="M20.736 21.453C21.936 22.353 23.736 21.753 22.086 20.102C17.134 15.301 18.185 2.097 12.033 2.097C5.881 2.097 6.931 15.301 1.98 20.102C0.179 21.903 2.13 22.353 3.33 21.453C7.982 18.302 7.682 12.75 12.033 12.75C16.384 12.75 16.084 18.302 20.736 21.453Z"/>
</symbol>
<symbol id="x" viewBox="0 0 24 24"><path fill="currentColor" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 0 0-1.829-1A8.975 8.975 0 0 0 5.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></symbol>
<symbol id="g" viewBox="0 0 24 24"><path d="M4 6h16v12H4zM8 10l3 2.5L8 15m5 0h3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-restart" viewBox="0 0 24 24"><path d="M4 4v6h6M4 10a8.4 8.4 0 1 1 .8 6" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-right" viewBox="0 0 24 24"><path d="M4 12h16m-7-7 7 7-7 7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-back" viewBox="0 0 24 24"><path d="M20 12H4m7-7-7 7 7 7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-send" viewBox="0 0 24 24"><path d="M12 20V4M5 11l7-7 7 7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-down" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="M4 12l5 5 11-11" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-reply" viewBox="0 0 24 24"><path d="M10 5 3 12l7 7v-4c5.5 0 8 1 11 4-1-8-4.5-10-11-10z" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-work" viewBox="0 0 24 24"><path d="M4 6h16v13H4zM9 6V3h6v3M4 11h16m-8-1v3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-swap" viewBox="0 0 24 24"><path d="M3 8h17l-4-4M21 16H4l4 4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-laptop" viewBox="0 0 24 24"><path d="M4 5h16v12H4zM2 19h20" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-pause" viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke="currentColor" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-play" viewBox="0 0 24 24"><path d="M7 4 20 12 7 20Z" stroke="currentColor" stroke-width="1.8" fill="currentColor" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-alert" viewBox="0 0 24 24"><path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 8v5m0 3.2h.01" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-minus" viewBox="0 0 24 24"><path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8.5 12h7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-copy" viewBox="0 0 24 24"><path d="M9 9h11v12H9zM5 15H3V3h11v3" stroke="currentColor" stroke-width="1.75" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-dl" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" stroke="currentColor" stroke-width="1.75" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-warn" viewBox="0 0 24 24"><path d="M12 8v5m0 3h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0" stroke="currentColor" stroke-width="1.75" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-book" viewBox="0 0 24 24"><path d="M5 4h13v16H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M3 18a2 2 0 0 1 2-2h13M8 8h6" stroke="currentColor" stroke-width="1.75" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-attach" viewBox="0 0 16 16"><path d="M13 7.5L7.5 13A3.25 3.25 0 0 1 2.9 8.4L8.95 2.35A2.1 2.1 0 0 1 11.9 5.3L6.3 10.9A0.95 0.95 0 0 1 4.95 9.55L9.4 5.1" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-at" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.5" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M10.5 8V9.25A1.75 1.75 0 0 0 13.75 9.25V8A5.75 5.75 0 1 0 11.1 12.85" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="i-lock" viewBox="0 0 16 16"><path d="M4.75 7H11.25A2 2 0 0 1 13.25 9V12A2 2 0 0 1 11.25 14H4.75A2 2 0 0 1 2.75 12V9A2 2 0 0 1 4.75 7Z" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.25 7V5A2.75 2.75 0 0 1 10.75 5V7" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 9.75V11.25" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/></symbol>
</defs></svg>`;

const CSS = `
*{box-sizing:border-box}
html,body,main{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#060609;-webkit-font-smoothing:antialiased;user-select:none;-webkit-user-select:none}
main{container-type:size;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","SF Pro Text",sans-serif}
svg{display:block;flex:none}
button{font:inherit;color:inherit;appearance:none;cursor:pointer;border:0;padding:0;background:none}
button,.flex,.pair,header,footer,.row,.brand,.key,.status,.head-actions,.provider-left,.provider-cmd{display:flex;align-items:center}
button{justify-content:center;gap:7px;white-space:nowrap;transition:color .16s,background .16s,transform .18s,box-shadow .2s}
button:hover:not(:disabled){color:#fff}
button:active:not(:disabled){transform:scale(.966)}
button:disabled{opacity:.45;cursor:default}
button:focus-visible{outline:2px solid #ffa756;outline-offset:3px}
#app{--orange:#ff9e56;--low:#b9b1ac;--line:#ffffff1e;--ease:cubic-bezier(.23,1,.32,1);--safe-left:0px;--sun-w:clamp(460px,min(102cqw,145cqh),1200px);--sun-h:calc(var(--sun-w) * .5175);--sun-top:max(18px,calc(50cqh - var(--sun-h) * .56 - 24px));background:#060609;color:#fff7f1;isolation:isolate;position:relative;width:100%;height:100%;overflow:hidden;padding:16px;font-size:14px;line-height:1.5;transition:background .45s}
#sun,.sky{pointer-events:none;position:absolute;z-index:-1}
.sky{inset:0;background:radial-gradient(ellipse 72% 48% at 50% -5%,#85330666,transparent),radial-gradient(ellipse 72% 29% at 50% 108%,#68280438,transparent),#100f11;opacity:0;transition:opacity .46s;overflow:hidden}
.sky canvas{position:absolute;width:max(100%,960px);left:50%;top:0;translate:-50% -18%;opacity:.35;mask-image:linear-gradient(black 26%,transparent 92%);-webkit-mask-image:linear-gradient(black 26%,transparent 92%);mix-blend-mode:screen}
#sun{top:var(--sun-top);left:50%;translate:-50% 0;width:var(--sun-w);transform-origin:50% 44%;transition:transform .59s var(--ease),opacity .48s;mask-image:linear-gradient(to bottom,transparent,#000 7% 84%,transparent),linear-gradient(to right,transparent,#000 8% 92%,transparent);-webkit-mask-image:linear-gradient(to bottom,transparent,#000 7% 84%,transparent),linear-gradient(to right,transparent,#000 8% 92%,transparent);mask-composite:intersect;-webkit-mask-composite:source-in}
#world{width:100%;display:block}
#sun i{position:absolute;top:29.2%;left:63.2%;width:2px;height:2px;box-shadow:0 0 35px 12px #ff983a7a,0 0 16px 3px #ffe4a987;border-radius:50%;animation:pulse 3.3s ease-in-out infinite}
#app:not([data-page="0"]) .sky{opacity:1}
#app:not([data-page="0"]) #sun{transform:translateY(-110px) scale(.22);opacity:0;transition:opacity .2s,transform .48s var(--ease)}
header,footer{position:absolute;justify-content:space-between;z-index:3;color:var(--low);font-size:12px}
header{top:0;height:48px;left:max(24px,var(--safe-left));right:clamp(20px,2.5cqw,32px)}
header button,footer button{padding:6px 1px}
.head-actions{gap:12px}
.close-btn{width:28px;height:28px;padding:0;border-radius:8px;color:var(--low);background:#ffffff08}
.close-btn:hover:not(:disabled){background:#ffffff18;color:#fff}
.icon-btn{width:32px;height:32px;padding:0;border-radius:9px;color:var(--low)}
.icon-btn:hover:not(:disabled){background:#ffffff12;color:#fff}
.icon-btn:focus-visible{outline-offset:2px}
.vers{font:11px ui-monospace,"SF Mono",monospace;color:#b5a7a0;letter-spacing:.045em}
.brand{gap:7px;color:#fff4e9}
.brand .vers{margin-left:4px;font-size:10px}
footer{bottom:clamp(16px,2.8cqh,28px);left:clamp(20px,2.8cqw,36px);right:clamp(20px,2.8cqw,36px);min-height:30px}
.dots{position:absolute;left:50%;transform:translateX(-50%);display:flex;gap:5px}
.dots i{display:block;width:6px;height:6px;border-radius:9px;background:#ffffff25;transition:width .3s}
.dots i.past{background:#a76740}
.dots i.now{background:var(--orange);width:22px;box-shadow:0 0 12px #ff711034}
.number{margin-left:auto;font:11px ui-monospace,"SF Mono",monospace;letter-spacing:.09em}
#body{position:absolute;inset:52px clamp(16px,3cqw,36px) clamp(54px,7.5cqh,76px);display:grid;place-items:center}
section{width:min(100%,468px);text-align:center;animation:appear .3s var(--ease)}
h1,h2,p{margin:0}
h2{font-size:clamp(24px,2.6cqw,30px);line-height:1.3;font-weight:600;letter-spacing:-.04em}
p{font-size:13.5px;color:var(--low);line-height:1.68;margin:9px auto 0;text-wrap:balance}
.primary{height:44px;border-radius:24px;padding:0 21px 0 28px;gap:10px;margin:0 auto;font-size:14px;font-weight:590;background:linear-gradient(176deg,#fffdf9,#ffeedd);color:#241710;box-shadow:0 3px 14px #0003,0 0 22px #fd8e2714,inset 0 1px #fff}
.primary:hover:not(:disabled){color:#1e130f;box-shadow:0 1px 22px #ff912544,0 0 0 3px #ffffff21}
.primary svg{width:18px;height:18px;transition:translate .2s}
.primary:hover:not(:disabled) svg{translate:2px 0}
.welcome{position:absolute;top:calc(var(--sun-top) + var(--sun-h) * .72 - 52px);left:0;right:0;margin:auto;width:100%;animation:none}
.welcome h1 svg{margin:auto;width:clamp(136px,14.5cqw,182px);height:auto;aspect-ratio:692 / 166}
.welcome .primary{margin-top:clamp(24px,4.2cqh,38px)}
.flex,.pair,.key,.status{gap:8px}
.row{justify-content:space-between;gap:10px}
.inset{background:linear-gradient(135deg,#ffffff0e,#ffffff07);border:1px solid var(--line);border-radius:17px;box-shadow:0 12px 32px #05000034,inset 0 1px #ffffff05;text-align:left;margin:20px 0 24px;overflow-x:hidden;overflow-y:auto;max-height:clamp(146px,calc(100cqh - 350px),320px)}
.inset::-webkit-scrollbar{width:5px}
.inset::-webkit-scrollbar-thumb{background:#ffffff24;border-radius:99px}
.inset>*+*{border-top:1px solid var(--line)}
.key{font-size:14px;font-weight:550;min-width:0}
.status{color:#9cddb4;gap:5px;font-size:12px;white-space:nowrap;flex-shrink:0}
.dim{color:var(--low)}
.device{display:grid;place-items:center;width:60px;height:60px;color:#ffc489;background:radial-gradient(ellipse at 70% 0,#74370f,#2c170d);border-radius:50%;box-shadow:inset 0 0 0 1px #ffb77966,0 0 35px #ff7a1638;margin:0 auto 24px;outline:1px solid #ffb16c28;outline-offset:9px}
.recheck{margin:14px auto 0;font-size:12px;color:var(--low);padding:4px 8px}
@keyframes pulse{50%{scale:.5}}
@keyframes appear{from{opacity:.75;transform:translateY(8px)}}
@keyframes spin{to{transform:rotate(1turn)}}
@keyframes menu{from{opacity:.6;transform:translateY(3px) scale(.985)}}
@keyframes openPop{from{transform:translateY(4px) scale(.98)}}

/* Step 2: 3-mode demo */
.demo{width:min(100%,548px);text-align:left;transform:translateY(-3px)}
.demo nav{display:flex;gap:16px;margin:0 auto 15px}
.demo nav button{font-size:13px;position:relative;flex:1;padding:7px 0 11px;color:#a49c97;font-weight:520}
.demo nav button[aria-pressed=true]{color:#fff2e5}
.demo nav button[aria-pressed=true] svg{color:var(--orange)}
.demo nav button:focus-visible{outline-offset:1px}
.track{position:absolute;bottom:0;height:2px;border-radius:10px;background:#ffffff1c;width:100%;overflow:hidden;left:0}
.track i{display:block;width:100%;height:100%;background:var(--orange);transform-origin:left;transform:scaleX(0)}
.demo h2{text-align:center;font-size:clamp(21px,2.4cqw,25px);letter-spacing:-.035em;margin:0}
.demo p{margin:5px auto 0;min-height:23px;text-align:center}
.chat{position:relative;height:clamp(284px,min(49cqh,380px),380px);margin:15px auto 0;padding:0 16px 14px;background:linear-gradient(145deg,#201f21,#19191b);border:1px solid #ffffff21;box-shadow:0 15px 30px #0003,inset 0 1px #ffffff06;border-radius:18px;display:flex;flex-direction:column;gap:10px;isolation:isolate}
.log{position:relative;overflow:hidden;flex:1;margin:0 2px;mask-image:linear-gradient(transparent,black 13px);-webkit-mask-image:linear-gradient(transparent,black 13px);display:flex;flex-direction:column;justify-content:flex-end}
.stack{flex:none;min-height:100%;display:flex;flex-direction:column;gap:11px;padding:19px 0 4px}
.entry{font-size:13px;line-height:1.52}
.entry .key{font-size:13px;gap:7px}
.key small{font-size:11.5px;font-weight:400;color:var(--low)}
.line{padding-left:24px;margin-top:3px;color:#efeae6;overflow-wrap:anywhere}
.user{padding:8px 12px;background:#343336;border-radius:14px 14px 4px 14px;align-self:flex-end;font-size:13px;line-height:1.5;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.label{display:inline-flex;align-items:center;gap:4px;color:#ffab62;background:#ff8c381c;font-size:12.5px;font-weight:520;padding:1px 5px;border-radius:5px;line-height:1.45;flex:none}
.composer{background:#262528;box-shadow:inset 0 1px #ffffff06,0 2px 10px #0003;border:1px solid #ffffff1f;border-radius:18px;padding:10px 12px 8px;position:relative;z-index:2;font-size:13px;display:flex;flex-direction:column;gap:4px}
.draft{min-height:48px;display:flex;align-items:flex-start;align-content:flex-start;flex-wrap:wrap;gap:5px;column-gap:4px;white-space:normal;padding:2px 2px 4px;line-height:1.5}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:4px;min-height:30px;color:#9f9893;font-size:12px}
.tb-left,.tb-right{display:flex;align-items:center;gap:2px;min-width:0}
.tb-right{margin-left:auto;gap:4px;flex-shrink:0}
.tb-ico{width:26px;height:26px;border-radius:7px;display:grid;place-items:center;color:#9f9893;flex:none}
.tb-perm{height:28px;padding:0 7px;border-radius:8px;display:inline-flex;align-items:center;gap:5px;color:#a9a29d;font-size:12px;white-space:nowrap;flex-shrink:0}
.tb-perm svg:last-child{opacity:.65}
.send{width:28px;height:28px;display:grid;place-items:center;border-radius:50%;background:#ffffff14;color:#9f9893;flex:none;transition:background .18s,color .18s,transform .22s}
.send.live{background:#ffa461;color:#24150c}
.send.press{transform:scale(.85)}
.pick{height:28px;display:inline-flex;align-items:center;gap:5px;padding:0 7px;border-radius:8px;color:#d6d0cb;font-size:12px;white-space:nowrap;transition:background .16s,color .16s,box-shadow .16s}
.pick svg:last-child{opacity:.65}
.pick.active,.label.active{box-shadow:0 0 0 1px #fb9d5a88;background:#ff912624;color:#ffc18e}
.demo .composer .pick.active{outline:1px solid #ffac6c77}
.empty{color:#8f8986}
.popup{width:235px;max-width:calc(100% - 16px);border-radius:12px;position:absolute;bottom:calc(100% + 6px);left:8px;padding:5px;border:1px solid #ffffff28;background:#303033;box-shadow:0 14px 31px #0007;transform-origin:18% bottom;animation:openPop .17s var(--ease);z-index:3}
.popup.pop-right{left:auto;right:44px;transform-origin:88% bottom}
.popup .row{font-size:12px;padding:6px 9px;border-radius:7px;height:33px}
.popup .chosen{color:#ffc08f;background:#ff964225}
.popup .chosen .flex{font-weight:560}
.popup small{color:#c0b8b3;font-size:11px}
.popup .flex{gap:8px}
.symbolAt{width:16px;text-align:center}
.paused #pop .popup{animation:none!important}
.cursor{border-right:1.5px solid #ffbc76;padding-right:1px}
.task{border:1px solid var(--line);border-radius:10px;background:#ffffff04;padding:8px 10px;font-size:12px}
.task .key{font-size:12px;gap:6px}
.task .status{font-size:11px}
.attention{color:#edb584}
.preview{display:flex;align-items:stretch;gap:8px;margin:8px 0 0 23px;pointer-events:none;user-select:none;-webkit-user-select:none}
.swatch{position:relative;overflow:hidden;min-height:66px;border-radius:13px;display:flex;justify-content:center;align-items:center;flex:1;min-width:0;padding:10px 10px;background:radial-gradient(112% 132% at 14% 108%,#f7dec2 0%,#f5ece1 46%,#faf6f0 100%);border:1px solid #a478543d;box-shadow:inset 0 1px 0 #ffffffde,inset 0 -1px 0 #a0704a14,0 5px 14px #00000038}
.swatch.dark{background:radial-gradient(118% 138% at 86% 112%,#3a1f12 0%,#1a1514 48%,#100f12 100%);border-color:#ffbc862b;box-shadow:inset 0 1px 0 #ffce9e26,inset 0 -1px 0 #00000073,0 5px 14px #00000057}
.sw-bg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.sw-actions{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;gap:6px;max-width:100%}
.sw-pri,.sw-sec{height:30px;border-radius:12px;font-size:11.5px;line-height:1;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;letter-spacing:-.01em}
.sw-pri{gap:4px;padding:0 10px 0 13px;background:linear-gradient(180deg,#be510f 0%,#a34109 100%);color:#fffaf5;font-weight:560;border:1px solid #752b0452;box-shadow:inset 0 1px 0 #ffd8ac66,0 4px 12px -3px #a341095c,0 1px 2px #4c1b0433}
.sw-pri svg{width:12px;height:12px;opacity:.88;flex:none;transform:translateY(.25px)}
.swatch.dark .sw-pri{background:linear-gradient(180deg,#ffb46e 0%,#f18f3d 100%);color:#241206;font-weight:590;border-color:#ffd4a461;box-shadow:inset 0 1px 0 #fff6e494,0 4px 14px -3px #f18f3d4d,0 1px 2px #0000007a}
.sw-sec{padding:0 10px;background:#6c482e13;color:#5c4333;font-weight:500;border:1px solid #744e3230;box-shadow:inset 0 1px 0 #ffffff8c}
.swatch.dark .sw-sec{background:#ffe4cc11;color:#d8c8bc;border-color:#ffc69829;box-shadow:inset 0 1px 0 #ffebd60f}
.switchlog{font-size:12px;display:flex;align-items:center;gap:6px;justify-content:center;color:#bdb7b3}
.switchlog b{color:#fff1e5;font-weight:550}
.playbar{display:flex;align-items:center;gap:14px;font-size:12px}
.playbar button{color:#d3c6bb}
#app[data-page="1"] footer{bottom:16px}
footer .primary{margin:0;font-size:13px;height:37px;padding:0 17px 0 21px;gap:8px}
footer .primary svg{width:17px;height:17px}

/* Step 3: Real Provider Detection & Guided Setup */
#app[data-page="2"] #body{grid-template-columns:minmax(0,1fr);overflow:auto;scrollbar-width:none}
#app[data-page="2"] #body::-webkit-scrollbar{display:none}
#app[data-page="2"] .agent{animation:none}
section.agent{width:min(100%,442px);position:relative;margin:auto}
.agent h2{font-size:clamp(22px,2.5cqw,26px);letter-spacing:-.032em;line-height:1.32;text-wrap:balance}
.agent p{margin-top:8px}
.agent .device{width:56px;height:56px;margin:6px auto 24px;outline-offset:8px;transition:box-shadow .35s ease}
.agent .device svg{width:28px;height:28px}
.agent .device.good{background:radial-gradient(ellipse at 70% 0,#345841,#14251f);color:#acf3c8;outline-color:#80f2c628;box-shadow:inset 0 0 0 1px #96efbc50,0 0 32px #80f2c619}
.agent .device.good svg{width:30px;height:30px}
.agent .device.bad{color:#ffb293}
.agent .inset{margin:22px 0 20px;border-color:#ffffff24;background:linear-gradient(139deg,#232123eb,#181719f5);border-radius:17px;max-height:none;overflow:hidden}
.agent .list-item{position:relative;transition:background .2s}
.agent .list-item.open{background:linear-gradient(105deg,#ffb2720a,#ff9e4107)}
.agent .list-item.is-disabled{opacity:.68}
.agent .provider{position:relative;overflow:hidden;isolation:isolate;width:100%;height:65px;display:flex;align-items:center;justify-content:space-between;padding:0 18px;gap:8px;text-align:left}
.agent .list-item .provider:hover:not(:disabled){background:#ffffff04}
.agent .list-item .provider[disabled]{opacity:.9}
.agent .provider.is-static{cursor:default}
.agent .provider:focus-visible{outline-offset:-4px}
.agent .provider canvas{position:absolute;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none}
.agent .key{gap:10px;white-space:nowrap;min-width:0;overflow:hidden}
.agent .key svg{flex-shrink:0}
.agent .who{text-align:left;min-width:0;overflow:hidden}
.agent .provider-name{display:block;font-size:14px;font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent .mini{font-size:11px;color:#ada4a0;line-height:1.4;margin-top:1px;font-weight:400;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent .cta{margin-left:auto;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:500;gap:5px;min-width:75px;padding:6px 13px;border-radius:22px;box-shadow:inset 0 0 0 1px #ffffff1c;color:#f8eee7;background:#ffffff0d;transition:background .2s;flex-shrink:0}
.agent .provider:hover:not(:disabled) .cta{background:#ffffff19}
.agent .cta.auth{background:#ff903a17;color:#ffc28d;box-shadow:inset 0 0 0 1px #ffa46035}
.agent .provider:hover:not(:disabled) .cta.auth{background:#ff903a2a}
.agent .cta.warn{color:#ffc0a3}
.agent .list-item.open .cta{background:#ffffff09;color:var(--low)}
.agent .list-item.open .cta svg{transform:rotate(180deg)}
.state{font-size:12px;color:#9cddb4;gap:5px;display:flex;align-items:center;flex-shrink:0;margin-left:10px}
.state.waiting{color:var(--low);gap:8px}
.state.tone-muted{color:#8f8883}
.seal{width:16px;height:16px;position:relative;flex:none;display:grid;place-items:center}
.seal svg{position:absolute;inset:0;overflow:visible}
.state span{white-space:nowrap}
.wait{display:block;width:12px;height:12px;border:1.5px solid #ffffff33;border-top-color:#f99432;border-radius:50%;animation:spin .8s linear infinite;flex:none}
.agent .recheck{height:28px;margin:0 auto;font-size:12px;padding:4px 8px}
.agent .primary+.recheck{margin-top:10px}
.agent.opened .device{display:none}
.agent.opened .inset{margin:17px 0 12px}
.agent.opened .provider{height:55px}
.agent.opened h2{font-size:23px}
.agent.opened .primary{height:37px;font-size:13px}
.agent .instructions{padding:0 17px 15px;animation:appear .3s var(--ease);font-size:12px;color:#d0c8c1;text-align:left}
.agent .provider .tiny{padding:7px 0;flex-shrink:0}
.agent .provider .cta:hover:not(:disabled){background:#ff903a35}
.agent .provider button.cta{margin-left:0}
.agent .inst-detail{margin-top:6px;font-size:11.5px;line-height:1.45;color:#ada4a0;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
.agent .error-detail{padding:0 18px 13px 50px;font-size:11.5px;line-height:1.45;color:#ffb296;text-align:left;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
.agent .terminal{display:flex;align-items:center;background:#0e0d0fc9;box-shadow:inset 0 0 0 1px #ffffff14;border-radius:9px;gap:8px;margin:9px 0 10px;padding:8px 10px;min-height:41px}
.agent .terminal code{font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;flex:1;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;cursor:text;color:#ffdcbd}
.agent .terminal button{height:24px;font-size:11px;gap:4px;color:#e2d8d0;padding:2px 4px;flex-shrink:0}
.agent .terminal button:hover:not(:disabled){color:#fff}
.agent .tiny{font-size:11px;color:#c3b8b0;gap:4px}
.agent .tiny:hover:not(:disabled){color:#fff}
.agent .actions{display:flex;align-items:center;justify-content:space-between;gap:8px}
.agent .checkingSlot{height:100px;display:flex;align-items:center;justify-content:center;gap:8px;color:#c6bdb6;font-size:12px;padding:0 16px}
.agent .utility{display:flex;justify-content:center;align-items:center;gap:12px;flex-wrap:wrap}
.agent .utility .recheck{margin:0}
.agent.opened .utility .primary{margin:0}
.agent .utility .hint{font-size:12px;color:#bfb6b0}
.agent .utility .hint:before{content:'·';margin-right:10px}
.provider-empty{padding:18px;font-size:13px;color:var(--low);display:flex;align-items:center;justify-content:center;gap:8px}
.provider-banner{padding:10px 14px;font-size:12px;line-height:1.45;color:#f28b79;background:#ec7f6a18;border-bottom:1px solid #ec7f6a30;text-align:left;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text}
#app .guide{position:absolute;inset:0;display:grid;place-items:center;z-index:12;background:#060506a8;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);padding:22px;animation:appear .2s var(--ease)}
#app .sheet{text-align:left;padding:24px 22px;width:min(370px,100%);background:linear-gradient(150deg,#292526,#1c1b1d);border:1px solid #ffffff22;box-shadow:0 18px 50px #0006;border-radius:18px}
#app .sheet h3{margin:0;font-weight:550;font-size:17px;display:flex;align-items:center;gap:8px;color:#fff7f1}
#app .sheet ol{padding-left:1.55em;margin:15px 0 21px;color:#e3dad4;font-size:13px;line-height:1.75}
#app .sheet li+li{margin-top:8px}
#app .sheet li::marker{color:#ffb170}
#app .sheet .primary{height:36px;font-size:13px;padding:0 21px;margin:0 0 0 auto}

/* Responsive: Narrow widths */
@container(max-width:520px){
  header{left:max(17px,var(--safe-left));right:17px}
  footer{left:17px;right:17px}
  .brand .vers{display:none}
  .demo nav{gap:9px;margin-bottom:13px}
  .demo nav button{font-size:12px;gap:5px}
  .demo h2{font-size:21px}
  .demo p{font-size:12px;line-height:1.5;min-height:20px;text-wrap:balance}
  .chat{margin-top:12px;padding:0 10px 10px;gap:6px}
  .entry,.draft,.user{font-size:12px}
  .entry .key{font-size:12px}
  .key small{font-size:11px}
  .stack{gap:10px}
  .demo .stack .entry{line-height:1.55}
  .composer{padding:8px 10px 7px;border-radius:16px}
  .draft{min-height:40px}
  .tb-ico{width:24px;height:24px}
  .tb-perm,.pick{padding:0 6px;font-size:11.5px;height:26px}
  .popup.pop-right{right:42px}
  .demo .task{padding:8px;gap:4px}
  .task .key{gap:5px}
  .preview{margin-left:0;gap:7px}
  .swatch{min-height:58px;padding:8px 8px;border-radius:12px}
  .sw-actions{gap:5px}
  .sw-pri,.sw-sec{height:27px;font-size:11px;border-radius:12px}
  .sw-pri{padding:0 8px 0 11px;gap:3px}
  .sw-pri svg{width:11px;height:11px}
  .sw-sec{padding:0 8px}
  .demo .popup{max-width:calc(100% + 2px)}
  .playbar{gap:11px}
  .agent .provider{padding:0 14px;height:58px}
  .agent .error-detail{padding:0 14px 11px 44px}
  .agent .provider-name{font-size:13px}
  .agent .cta{min-width:68px;padding:5px 10px}
  .agent .instructions{padding:0 13px 13px}
  h2{font-size:24px}
  #body{inset:50px 13px 54px}
  .agent p{max-width:24em}
  .dots{gap:4px}
}
@container(max-width:390px){
  .demo nav button svg{display:none}
  .demo nav button{font-size:12px}
  .playbar button{gap:4px}
  .chat{padding:0 9px 10px}
  .demo h2{font-size:20px}
  .entry .line{padding-left:0}
  .composer{padding:8px 9px 7px}
  .draft{min-height:36px}
  .tb-perm span{max-width:48px;overflow:hidden;text-overflow:ellipsis}
  .popup.pop-right{right:10px}
  .send{width:26px;height:26px}
  .preview{gap:6px}
  .preview.has-more{flex-direction:column}
  .swatch{min-height:52px}
  .sw-pri,.sw-sec{font-size:10.5px;height:26px}
  .task .key small{display:none}
  .agent .provider-name{font-size:12.5px}
  .agent .mini{font-size:10px}
  .agent .provider{padding:0 12px}
  .agent .error-detail{padding:0 12px 10px 12px}
  .agent .terminal{padding:7px 8px}
  .agent .terminal code{font-size:11px}
  .agent .utility{gap:6px}
  .agent .utility .hint:before{margin-right:6px}
  .agent .instructions{font-size:11.5px}
  .state{font-size:11px}
  .playbar{gap:9px}
  .dots i.now{width:15px}
  footer .primary{padding:0 11px 0 15px}
  .user{padding:7px 9px}
  .label{font-size:11.5px}
}

/* Responsive: Short heights (down to 480x420 minSize) */
@container(max-height:490px){
  #app{--sun-top:max(8px,calc(50cqh - var(--sun-h) * .56 - 20px))}
  footer{bottom:12px}
  #body{inset:48px 12px 46px}
  .welcome{top:calc(var(--sun-top) + var(--sun-h) * .70 - 48px)}
  .welcome h1 svg{width:124px}
  .welcome .primary{margin-top:18px;height:39px}
  .demo nav{margin-bottom:8px}
  .demo h2{font-size:19px}
  .demo p{font-size:12px;min-height:18px;margin-top:3px}
  .chat{height:clamp(198px,calc(100cqh - 208px),288px);margin-top:8px;padding:0 10px 9px;gap:6px}
  .draft{min-height:34px}
  .preview{margin-top:6px}
  .swatch{min-height:54px;padding:7px 8px}
  .agent .device{width:44px;height:44px;margin:2px auto 12px;outline-offset:6px}
  .agent .device svg{width:22px;height:22px}
  .agent h2{font-size:21px}
  .agent p{font-size:12px;margin-top:4px}
  .agent .inset{margin:12px 0 12px}
  .agent .provider{height:52px}
  .agent .primary{height:38px}
}

@media(prefers-reduced-motion:reduce){
  *,*:before,*:after{animation:none!important;transition:none!important}
}
#app.reduce-motion,#app.reduce-motion *,#app.reduce-motion *:before,#app.reduce-motion *:after{
  animation:none!important;transition:none!important
}
`;

export function buildOnboardingHtml(nonce: string, initialState: OnboardingWebState): string {
  const safeNonce = escapeScriptJson(nonce);
  const safeInitial = escapeScriptJson(initialState);

  return `<!doctype html>
<html lang="${initialState.locale === "en" ? "en" : "zh-CN"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
<style>${CSS}</style>
</head>
<body>
${SVG_SPRITES}
<main>
<div id="app" data-page="0">
  <div class="sky"><canvas id="dust" width="1600" height="728"></canvas></div>
  <div id="sun"><canvas id="world" aria-label=""></canvas><i></i></div>
  <header id="head"></header>
  <div id="body"></div>
  <footer id="foot"></footer>
</div>
</main>
<script>
(function(){
"use strict";
const NONCE = ${safeNonce};
let state = ${safeInitial};

function post(type, extra){
  try{
    if(window.nsh && typeof window.nsh.postMessage === "function"){
      window.nsh.postMessage(JSON.stringify(Object.assign({ nonce: NONCE, type: type }, extra || {})));
    }
  }catch(_e){}
}

window.addEventListener("error", function(ev){
  post("pageError", { message: String(ev && (ev.message || (ev.error && ev.error.message)) || "Script error").slice(0, 512) });
});
window.addEventListener("unhandledrejection", function(ev){
  const r = ev && ev.reason;
  post("pageError", { message: String((r && r.message) || r || "Unhandled rejection").slice(0, 512) });
});
document.addEventListener("dragover", function(e){ e.preventDefault(); });
document.addEventListener("drop", function(e){ e.preventDefault(); });
document.addEventListener("click", function(e){
  const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
  if(a) e.preventDefault();
}, true);

function esc(value){
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const cv = document.getElementById("world");
const c = cv.getContext("2d");
const W = 800, H = 414, S = 2, T = Math.PI * 2;
cv.width = W * S;
cv.height = H * S;

const paths = [
  "M543.2 618.7Q547.9 618.4 550.7 616.7Q553.5 615.0 577.7 589.2Q602.0 563.5 631.2 534.2Q660.5 505.0 663.8 499.8Q667.1 494.6 668.1 490.1Q669.0 485.5 668.2 480.8Q667.4 476.1 664.7 471.8Q662.0 467.5 658.9 465.1Q655.9 462.6 645.8 456.2Q635.6 449.9 626.4 445.1Q617.2 440.3 605.3 435.7Q593.5 431.0 572.5 425.7Q551.5 420.4 546.3 421.5Q541.1 422.6 537.3 424.8Q533.6 427.1 530.0 432.5Q526.5 438.0 525.8 441.3Q525.0 444.5 525.1 525.4Q525.2 606.3 527.1 609.9Q529.1 613.4 531.5 615.5Q534.0 617.5 536.3 618.2Q538.6 618.9 543.2 618.7Z",
  "M484.4 618.5Q489.9 618.4 493.9 615.4Q497.9 612.4 499.4 608.9Q500.9 605.4 500.9 523.5Q500.9 441.6 499.8 438.2Q498.8 434.7 495.6 430.9Q492.4 427.1 488.7 424.8Q484.9 422.6 480.3 421.4Q475.6 420.3 464.3 422.4Q453.0 424.5 440.8 427.8Q428.5 431.0 417.4 435.4Q406.4 439.9 395.9 445.4Q385.4 450.9 375.1 457.6Q364.9 464.4 362.0 467.5Q359.1 470.6 356.7 475.2Q354.4 479.9 354.2 485.1Q354.1 490.4 355.7 494.8Q357.2 499.3 361.4 504.1Q365.5 509.0 384.8 527.7Q404.0 546.5 406.5 549.5Q409.0 552.5 440.3 583.7Q471.5 615.0 472.9 616.1Q474.4 617.1 476.6 617.9Q478.8 618.7 484.4 618.5Z",
  "M823.8 685.7Q828.0 685.5 831.7 684.2Q835.5 683.0 839.4 679.4Q843.4 675.9 845.1 672.1Q846.8 668.3 847.4 662.5Q847.9 656.6 846.4 642.6Q844.8 628.7 842.2 616.3Q839.7 603.8 835.8 590.7Q832.0 577.5 826.1 562.4Q820.1 547.4 815.5 537.5Q810.8 527.7 800.4 510.6Q790.0 493.5 779.0 479.0Q767.9 464.6 762.5 458.5Q757.0 452.5 751.7 447.3Q746.4 442.1 743.0 440.5Q739.5 439.0 733.5 438.5Q727.6 438.1 723.7 439.2Q719.8 440.3 717.0 443.0Q714.1 445.6 711.5 449.5Q709.0 453.5 708.5 458.5Q708.0 463.5 708.7 466.8Q709.3 470.2 711.7 473.8Q714.1 477.4 720.0 483.5Q725.9 489.6 735.9 502.1Q745.8 514.7 755.5 530.0Q765.1 545.4 770.8 556.7Q776.4 568.1 781.1 580.4Q785.7 592.8 788.2 601.8Q790.7 610.8 793.7 630.3Q796.8 649.7 797.0 657.0Q797.2 664.3 799.0 669.5Q800.9 674.6 803.7 677.8Q806.6 680.9 809.8 682.7Q813.1 684.4 816.3 685.2Q819.6 685.9 823.8 685.7Z",
  "M357.9 674.1Q437.2 674.3 440.2 674.0Q443.2 673.7 445.7 672.7Q448.3 671.8 451.5 669.0Q454.8 666.3 456.5 664.0Q458.1 661.6 459.0 658.5Q459.8 655.3 459.9 651.5Q459.9 647.6 459.2 644.8Q458.4 642.1 457.0 639.5Q455.5 637.0 398.2 579.8Q340.9 522.6 335.7 520.3Q330.5 518.0 327.0 517.5Q323.6 517.1 320.0 518.0Q316.4 518.9 311.4 521.9Q306.4 524.9 298.0 536.5Q289.7 548.2 283.8 558.8Q277.9 569.4 272.7 581.7Q267.5 594.0 263.0 608.0Q258.5 622.0 256.4 632.9Q254.2 643.7 254.9 648.8Q255.5 654.0 257.5 658.0Q259.5 662.0 264.1 666.4Q268.7 670.8 273.7 672.3Q278.6 673.9 357.9 674.1Z",
  "M201.8 683.6Q208.0 683.5 210.8 682.3Q213.6 681.1 216.0 679.5Q218.4 677.9 220.9 673.9Q223.4 669.9 224.1 667.1Q224.8 664.3 226.0 650.0Q227.2 635.7 229.3 624.3Q231.3 612.8 233.8 602.3Q236.3 591.8 241.9 575.9Q247.6 560.1 252.4 549.9Q257.2 539.7 261.7 531.7Q266.2 523.7 276.4 508.9Q286.6 494.1 298.1 481.1Q309.5 468.0 324.8 454.8Q340.1 441.6 350.9 434.4Q361.7 427.2 368.7 423.2Q375.7 419.2 386.9 413.9Q398.1 408.6 417.8 401.8Q437.6 395.1 450.7 392.2Q463.8 389.3 471.2 388.2Q478.6 387.1 484.6 386.6Q490.5 386.0 508.0 386.0Q525.5 386.0 535.8 387.2Q546.2 388.3 560.2 391.3Q574.2 394.3 581.6 396.4Q589.0 398.5 602.0 403.5Q614.9 408.6 626.1 413.9Q637.3 419.2 649.3 426.2Q661.2 433.3 665.8 434.0Q670.4 434.7 673.7 434.1Q676.9 433.4 680.1 431.6Q683.3 429.8 686.7 426.2Q690.1 422.6 691.4 419.9Q692.7 417.2 693.3 414.3Q693.9 411.4 692.3 405.6Q690.8 399.7 688.0 396.5Q685.3 393.2 673.0 385.5Q660.6 377.9 648.3 371.7Q635.9 365.6 624.1 360.9Q612.2 356.3 589.2 350.3Q566.2 344.3 554.7 342.8Q543.3 341.2 534.9 340.6Q526.5 340.0 513.5 340.0Q500.5 340.0 487.6 341.1Q474.7 342.2 465.3 343.8Q455.8 345.3 441.3 348.8Q426.8 352.3 420.7 354.2Q414.5 356.0 402.9 360.4Q391.4 364.9 377.5 371.5Q363.7 378.2 355.0 383.0Q346.4 387.9 337.5 393.5Q328.7 399.2 314.6 409.6Q300.6 420.1 290.0 429.5Q279.5 439.0 272.5 446.0Q265.5 453.0 256.6 463.6Q247.6 474.1 240.1 484.6Q232.6 495.1 223.7 509.7Q214.9 524.4 209.5 535.5Q204.2 546.7 199.3 558.8Q194.5 571.0 189.4 588.4Q184.3 605.8 181.8 619.3Q179.2 632.7 178.1 641.6Q177.1 650.6 177.1 657.0Q177.0 663.5 177.5 666.0Q178.0 668.5 179.3 671.2Q180.6 673.9 184.9 677.6Q189.1 681.4 192.4 682.6Q195.7 683.8 201.8 683.6Z",
  "M719.6 416.3Q721.0 416.4 755.0 404.4Q788.9 392.4 795.8 389.3Q802.6 386.1 806.6 383.6Q810.5 381.0 815.1 375.1Q819.7 369.2 821.3 363.3Q823.0 357.5 822.9 353.1Q822.8 348.7 821.8 344.7Q820.7 340.8 816.8 335.2Q812.9 329.6 806.9 325.6Q800.9 321.6 795.6 320.4Q790.3 319.2 787.4 319.1Q784.5 319.0 777.6 320.6Q770.7 322.2 767.1 324.1Q763.5 326.0 759.3 329.3Q755.0 332.5 751.6 337.1Q748.2 341.7 743.5 350.5Q738.8 359.3 729.7 380.7Q720.6 402.1 718.7 408.2Q716.8 414.4 717.5 415.3Q718.2 416.2 719.6 416.3Z",
  "M663.8 673.6Q746.0 673.5 750.6 671.1Q755.3 668.8 758.4 665.9Q761.5 663.0 763.6 659.6Q765.8 656.3 766.7 653.2Q767.7 650.2 767.8 646.4Q767.9 642.6 766.8 635.2Q765.7 627.8 762.1 614.9Q758.5 602.0 752.3 587.2Q746.2 572.3 741.5 563.5Q736.8 554.7 731.6 546.4Q726.4 538.1 720.4 530.6Q714.4 523.1 707.4 520.1Q700.3 517.2 697.1 517.3Q693.8 517.3 689.3 518.8Q684.8 520.3 680.6 523.1Q676.5 526.0 674.3 528.8Q672.0 531.5 652.3 550.8Q632.5 570.0 600.5 603.0Q568.5 636.0 566.7 639.2Q564.9 642.4 564.0 645.0Q563.2 647.7 563.3 650.9Q563.3 654.2 565.0 659.0Q566.6 663.9 570.6 667.4Q574.5 671.0 578.1 672.4Q581.7 673.8 663.8 673.6Z"
].map(function(v){ return new Path2D(v); });

function rng(s){ return function(){ return ((s = Math.imul(s, 1664525) + 1013904223 >>> 0) / 4294967296); }; }
function clamp(x){ return Math.min(1, Math.max(0, x)); }
function smooth(t, a, b){ if(a === undefined) a = 0; if(b === undefined) b = 1; const k = clamp((t - a) / (b - a)); return k * k * (3 - 2 * k); }
function surface(w, h){ const el = document.createElement("canvas"); el.width = w * S; el.height = h * S; const d = el.getContext("2d"); d.scale(S, S); return d; }
function gradient(g, stops){ stops.forEach(function(pair){ g.addColorStop(pair[0], pair[1]); }); return g; }
function glow(d, x, y, r, stops, sy, rot){
  if(sy === undefined) sy = 1;
  if(rot === undefined) rot = 0;
  d.save(); d.translate(x, y); d.rotate(rot); d.scale(1, sy);
  d.fillStyle = gradient(d.createRadialGradient(0, 0, 0, 0, 0, r), stops);
  d.beginPath(); d.arc(0, 0, r, 0, T); d.fill(); d.restore();
}
function dot(d, x, y, r, col){ d.beginPath(); d.arc(x, y, r, 0, T); d.fillStyle = col; d.fill(); }
function flare(d, x, y, size){
  d.save(); d.globalCompositeOperation = "lighter";
  glow(d, x, y, size, [[0,"#fff"],[.03,"#fff8d6"],[.09,"#ffb34b"],[.23,"#ff6205b0"],[.56,"#f7420039"],[1,"#ff540000"]]);
  [[1.8,.009,0],[.63,.019,-1.14],[.39,.028,.71],[.55,.093,0]].forEach(function(item){
    glow(d, x, y, size * item[0], [[0,"#fff"],[.07,"#ffecc1"],[.32,"#fc8b3366"],[1,"#ff620000"]], item[1], item[2]);
  });
  d.restore();
}

const bg = surface(W, H), random = rng(327);
bg.fillStyle = "#060609"; bg.fillRect(0, 0, W, H);
glow(bg, 400, 231, 425, [[0,"#a63a0b"],[.41,"#4a1607"],[.72,"#1b0a07"],[1,"#06060900"]], .57);
for(let i = 0; i < 1960; i++){
  const x = random() * W, y = random() * 290, r = .12 + Math.pow(random(), 5) * .76;
  dot(bg, x, y, r, "rgba(255,222,192," + (.07 + random() * .64) + ")");
  if(i % 103 === 0) flare(bg, x, y, random() * 6 + 3);
}
const disk = surface(850, 850); disk.translate(425, 425); disk.globalCompositeOperation = "lighter";
glow(disk, 0, 0, 411, [[0,"#0000"],[.353,"#fff7c9"],[.362,"#ffcd6d"],[.373,"#ff7714"],[.397,"#c33908"],[.46,"#7f2306"],[.55,"#441204"],[.68,"#1c060260"],[1,"#ff420000"]]);
for(let i = 0; i < 12800; i++){
  const a = random() * T, dx = Math.cos(a), dy = Math.sin(a);
  const l = Math.pow(random(), 3) * (73 + 110 * Math.pow(Math.cos(a * 3 + .35), 4)) + 12, r = 150 + l;
  disk.strokeStyle = "rgba(255,109,25," + (.006 + random() * .029) + ")";
  disk.lineWidth = .23 + random() * .84;
  disk.beginPath(); disk.moveTo(149 * dx, 149 * dy);
  disk.quadraticCurveTo((150 + l * .4) * dx, (150 + l * .4) * dy, Math.cos(a + .07 * Math.sin(a * 8)) * r, Math.sin(a + .07 * Math.sin(a * 8)) * r);
  disk.stroke();
}
for(let i = 0; i < 8500; i++){
  const a = random() * T, r = 150 + Math.pow(random(), 4) * (35 + Math.cos(5 * a) * 11);
  dot(disk, Math.cos(a) * r, Math.sin(a) * r, Math.pow(random(), 3) * .82 + .16, "rgba(255,136,48," + (random() * .7) + ")");
}
for(let i = 0; i < 8; i++){
  disk.strokeStyle = "#ff9a4566"; disk.lineWidth = random() * 1.7;
  disk.beginPath(); disk.arc(0, 0, 149.5 + random() * 2, 0, T); disk.stroke();
}
disk.globalCompositeOperation = "source-over";
dot(disk, 0, 0, 149.7, "#060509");
glow(disk, 0, 0, 150, [[0,"#0c080b"],[.64,"#0b0709"],[.9,"#160a07"],[.975,"#451909"],[.991,"#a95418"],[1,"#ffce76"]]);

// Split orbital elliptical arcs from faint background stardust so Step 1 can animate the arcs live with zero ghosting.
const orbitArcs = [];
for(let i = 0; i < 70; i++){
  const r = random() * 300 + 174;
  const lw = random() * .55 + .14;
  const alpha = Math.pow(random(), 3) * .27 + .023;
  const ry = r * (.11 + random() * .22);
  orbitArcs.push({ rx: r, ry: ry, lw: lw, alpha: alpha, depth: (r - 174) / 300 });
}
const trailDust = surface(800, 364); trailDust.translate(400, 250); trailDust.rotate(-.245); trailDust.globalCompositeOperation = "lighter";
for(let i = 0; i < 10400; i++){
  const a = random() * T, d = 155 + Math.pow(random(), 1.6) * 305;
  const x = Math.cos(a) * d, y = Math.sin(a) * d * (.095 + .25 * Math.pow(random(), 2));
  dot(trailDust, x, y, .1 + Math.pow(random(), 6) * 1.25, "rgba(255," + (89 + Math.floor(random() * 115)) + ",65," + random() * .71 + ")");
  if(i % 407 === 0) flare(trailDust, x, y, random() * 12 + 2);
}

const land = surface(800, 180); land.globalCompositeOperation = "lighter";
for(let i = 0; i < 5300; i++){
  const x = random() * 800, y = Math.pow(random(), 2) * 117;
  const al = (1 - y / 120) * random() * .43 * (.15 + Math.exp(-Math.pow((x - 400) / 157, 2)));
  land.fillStyle = "rgba(255," + (76 + (random() * 92 | 0)) + ",24," + al + ")";
  land.fillRect(x, y, Math.pow(random(), 3) * (15 + y * .25) + .3, .15 + random() * .55);
}
glow(land, 400, 1, 435, [[0,"#fff1bd"],[.34,"#ffb965"],[.61,"#ff630036"],[1,"#ff5a0000"]], .009);
glow(land, 400, 1, 369, [[0,"#ffbd58"],[.41,"#e6631888"],[1,"#ff620000"]], .065);
const reflection = surface(W, 200);
const HY = 253, SETTLED_CY = 257;

const waterRows = (function(){
  const wr = rng(709), rows = [];
  for(let y = 0; y < 103; y++){
    const k = y / 103;
    rows.push({
      y: y,
      k: k,
      baseOff: (wr() - .5) * (12 + 77 * k),
      from: HY - 3 - y * 1.73 - wr() * 3,
      alpha: (.67 + wr() * .29) * Math.pow(1 - k, 2.2),
      phase: wr() * T,
      speed: .95 + wr() * .85
    });
  }
  return rows;
})();

const waterFadeGrad = gradient(c.createLinearGradient(0, HY, 0, 402), [[0,"#07060800"],[.25,"#0706083a"],[.63,"#070608ee"],[1,"#070608"]]);

function paintWater(ring, waveTime, waveEase){
  c.fillStyle = "#070608"; c.fillRect(0, HY + 1, 800, 175);
  c.save(); c.globalAlpha = .6; c.drawImage(land.canvas, 0, HY, 800, 180); c.restore();
  reflection.drawImage(cv, 0, 60 * S, W * S, 200 * S, 0, 0, W, 200);
  for(let idx = 0; idx < waterRows.length; idx++){
    const row = waterRows[idx];
    const shimmer = waveEase > 0
      ? Math.sin(waveTime * row.speed + row.y * .18 + row.phase) * (1.2 + 5.2 * row.k) * waveEase
      : 0;
    c.globalAlpha = row.alpha;
    c.drawImage(reflection.canvas, 0, (row.from - 60) * S, W * S, 2, row.baseOff + shimmer, HY + 1 + row.y, W, 1.05);
  }
  c.globalAlpha = 1;
  c.fillStyle = waterFadeGrad;
  c.fillRect(0, HY + 1, 800, 162);
  c.globalCompositeOperation = "lighter";
  glow(c, 400, HY, 405, [[0,"#ffcb6a"],[.36,"#ff973d"],[.57,"#ff82147a"],[1,"#ff5a0000"]], .0045);
  flare(c, 250, HY, 6 + ring * 25); flare(c, 550, HY, 9 + ring * 29);
  c.globalCompositeOperation = "source-over";
}

function paintEmblemPaths(ctx, p){
  const lit = smooth(p, .36, .86), ring = smooth(p, .32, .75), spark = smooth(p, .63, .97);
  ctx.save(); ctx.scale(.445, .445); ctx.translate(-512, -686);
  const gold = gradient(ctx.createLinearGradient(443, 387, 520, 686), [[0,"#f9b674"],[.045,"#bd622b"],[.29,"#9f491d"],[.58,"#622709"],[.85,"#260e09"],[1,"#af4108"]]);
  const edge = gradient(ctx.createLinearGradient(457, 416, 561, 677), [[0,"#fffbdf"],[.18,"#ffba6d"],[.49,"#fe7e22"],[.76,"#db5816"],[1,"#ffa12e"]]);
  const dark = gradient(ctx.createLinearGradient(432, 432, 512, 676), [[0,"#c96627"],[.08,"#883e17"],[.33,"#45200f"],[.67,"#20100d"],[.9,"#150b0c"],[1,"#753212"]]);
  const orange = gradient(ctx.createLinearGradient(618, 537, 703, 680), [[0,"#fff0a6"],[.25,"#ffc15a"],[.61,"#ff8410"],[.86,"#ff6302"],[1,"#fb8d1b"]]);
  [4,2,3,1,0,6,5].forEach(function(i){
    const rim = i === 4 || i === 2, acc = i === 6 || i === 5;
    const k = rim ? ring : acc ? (i === 5 ? spark : smooth(p, .53, .88)) : lit;
    if(!k) return;
    ctx.save(); ctx.globalAlpha = k;
    ctx.fillStyle = i === 5 ? "#ff9d1a" : acc ? orange : rim ? gold : dark;
    ctx.strokeStyle = acc ? "#fff4be" : edge; ctx.lineWidth = 2.8;
    ctx.shadowColor = acc ? "#ff7501" : "#fc6403"; ctx.shadowBlur = acc ? 28 : 11;
    ctx.fill(paths[i]); ctx.stroke(paths[i]); ctx.shadowBlur = 0;
    ctx.clip(paths[i]); ctx.lineWidth = 8; ctx.strokeStyle = "#ff9d383b"; ctx.stroke(paths[i]);
    glow(ctx, 655, 415, 280, [[0,"#fff5c4"],[.25,"#ff923642"],[1,"#ff8d0800"]]);
    ctx.restore();
  });
  ctx.restore();
}

// The same opaque face occludes the corona during the reveal and in the cached final artwork.
function paintEmblem(ctx, p){
  dot(ctx, 0, 0, 149.4, "#060509");
  glow(ctx, 0, 0, 150, [[0,"#0c080b"],[.64,"#0b0709"],[.9,"#160a07"],[.975,"#451909"],[.991,"#a95418"],[1,"#ffce76"]]);
  paintEmblemPaths(ctx, p);
}

const emblemLayer = surface(W, HY + 1);
emblemLayer.translate(400, SETTLED_CY);
paintEmblem(emblemLayer, 1);

const liveRng = rng(8821);
const liveRays = Array.from({ length: 92 }, function(_, i){
  const layer = i < 26 ? 0 : i < 64 ? 1 : 2;
  return {
    a: -Math.PI * 1.03 + liveRng() * (Math.PI * 1.06),
    layer: layer,
    len: layer === 0 ? 118 + liveRng() * 105 : layer === 1 ? 66 + liveRng() * 86 : 32 + liveRng() * 52,
    w: layer === 0 ? 1.5 + liveRng() * 2.4 : layer === 1 ? .95 + liveRng() * 1.5 : .6 + liveRng() * .9,
    alpha: layer === 0 ? .06 + liveRng() * .07 : layer === 1 ? .085 + liveRng() * .095 : .11 + liveRng() * .1,
    speed: (layer === 0 ? .38 : layer === 1 ? .6 : .82) + liveRng() * .38,
    phase: liveRng() * T,
    swayAmp: (layer === 0 ? .042 : layer === 1 ? .032 : .022) * (liveRng() < .5 ? -1 : 1),
    swaySpeed: .26 + liveRng() * .3,
    curve: (liveRng() - .5) * .13,
    warm: liveRng() > .4
  };
});

const emberColors = ["#fff5d0", "#ffd47a", "#ffa042", "#ff7824"];
const liveEmbers = Array.from({ length: 120 }, function(){
  return {
    a0: -Math.PI * 1.02 + liveRng() * (Math.PI * 1.04),
    r0: 149 + liveRng() * 7,
    maxDist: 52 + Math.pow(liveRng(), 1.1) * 178,
    speed: .072 + liveRng() * .135,
    phase: liveRng(),
    swirl: (liveRng() - .5) * .3,
    wobble: .014 + liveRng() * .036,
    wobbleFreq: 2.2 + liveRng() * 3.4,
    r: .48 + Math.pow(liveRng(), 2.1) * 1.5,
    bright: .44 + liveRng() * .56,
    halo: liveRng() > .8,
    col: emberColors[Math.floor(liveRng() * emberColors.length)]
  };
});

// Depth-layered motion parameters for each of the 70 orbital arcs (left lifts lightly from horizon; right unfurls outward).
for(let i = 0; i < orbitArcs.length; i++){
  const arc = orbitArcs[i];
  const d = arc.depth;
  const dir = liveRng() < .5 ? -1 : 1;
  arc.rotAmp = (.034 + d * .034 + liveRng() * .018) * dir;
  arc.rotSpeed = .26 + (1 - d * .42) * .26 + liveRng() * .16;
  arc.rxAmp = .04 + d * .055 + liveRng() * .022;
  arc.ryAmp = .11 + d * .11 + liveRng() * .05;
  arc.breathSpeed = .22 + liveRng() * .25;
  arc.driftX = d * (6 + liveRng() * 10);
  arc.driftY = -(3.5 + (1 - d) * 4.5 + liveRng() * 4.5);
  arc.phase = liveRng() * T;
  arc.phase2 = liveRng() * T;
  arc.shimmerSpeed = .35 + liveRng() * .42;
  arc.hasSheen = arc.alpha > .075 && liveRng() > .45;
  arc.sheenSpeed = (.16 + liveRng() * .2) * (liveRng() > .25 ? 1 : -1);
  arc.sheenSpan = .38 + liveRng() * .42;
}
const arcPoses = orbitArcs.map(function(arc){
  return { cx: 400, cy: 250, rot: -.245, cosR: Math.cos(-.245), sinR: Math.sin(-.245), rx: arc.rx, ry: arc.ry, alphaMul: 1 };
});

function updateArcPoses(t){
  for(let i = 0; i < orbitArcs.length; i++){
    const arc = orbitArcs[i], pose = arcPoses[i];
    if(t === null){
      pose.cx = 400; pose.cy = 250; pose.rot = -.245;
      pose.cosR = Math.cos(-.245); pose.sinR = Math.sin(-.245);
      pose.rx = arc.rx; pose.ry = arc.ry; pose.alphaMul = 1;
      continue;
    }
    const s1 = Math.sin(t * arc.rotSpeed + arc.phase);
    const s2 = Math.sin(t * arc.breathSpeed + arc.phase2);
    const lift = Math.sin(t * arc.breathSpeed * .72 + arc.phase * .6);
    pose.cx = 400 + s2 * arc.driftX;
    pose.cy = 250 + lift * arc.driftY;
    pose.rot = -.245 + s1 * arc.rotAmp;
    pose.cosR = Math.cos(pose.rot);
    pose.sinR = Math.sin(pose.rot);
    pose.rx = arc.rx * (1 + s2 * arc.rxAmp);
    pose.ry = arc.ry * (1 + (s2 * .65 + s1 * .35) * arc.ryAmp);
    // Stagger the light, never the motion. Outer orbits emerge last.
    const reveal = smooth(t, .08 + .32 * arc.depth, 1.12 + .55 * arc.depth);
    pose.alphaMul = reveal * (1 + .18 * Math.sin(t * arc.shimmerSpeed + arc.phase2));
  }
}

function paintOrbitArcs(ctx, t, alphaScale){
  updateArcPoses(t);
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  for(let i = 0; i < orbitArcs.length; i++){
    const arc = orbitArcs[i], pose = arcPoses[i];
    const al = arc.alpha * pose.alphaMul * alphaScale;
    if(al === 0) continue;
    ctx.lineWidth = arc.lw;
    ctx.strokeStyle = "rgba(255,145,69," + al + ")";
    ctx.beginPath();
    ctx.ellipse(pose.cx, pose.cy, pose.rx, pose.ry, pose.rot, 0, T);
    ctx.stroke();
    if(t !== null && arc.hasSheen){
      const a0 = arc.phase + t * arc.sheenSpeed;
      ctx.lineWidth = arc.lw + .42;
      ctx.strokeStyle = "rgba(255,198,128," + (al * .75) + ")";
      ctx.beginPath();
      ctx.ellipse(pose.cx, pose.cy, pose.rx, pose.ry, pose.rot, a0, a0 + arc.sheenSpan);
      ctx.stroke();
    }
  }
  ctx.restore();
}

// Bind gliding orbital stardust directly to live orbitArcs so particles travel along the moving curves.
const visibleArcIndices = [];
for(let i = 0; i < orbitArcs.length; i++){
  if(orbitArcs[i].alpha >= .045) visibleArcIndices.push(i);
}
const orbitalMotes = Array.from({ length: 84 }, function(){
  const useVisible = visibleArcIndices.length > 0 && liveRng() < .72;
  const arcIdx = useVisible
    ? visibleArcIndices[Math.floor(liveRng() * visibleArcIndices.length)]
    : Math.floor(liveRng() * orbitArcs.length);
  return {
    arcIdx: arcIdx,
    a0: liveRng() * T,
    omega: (.048 + liveRng() * .098) * (liveRng() > .18 ? 1 : -1),
    r: .5 + Math.pow(liveRng(), 2.3) * 1.48,
    bright: .4 + liveRng() * .6,
    twFreq: 1.0 + liveRng() * 1.75,
    twPhase: liveRng() * T,
    glint: liveRng() > .76,
    col: emberColors[Math.floor(liveRng() * emberColors.length)]
  };
});

const INTRO_SECONDS = 2.4;

// Only the logo reveal finishes. All environmental motion keeps the same clock and phase.
function drawAmbient(t, still){
  const p = Math.min(1, t / INTRO_SECONDS);
  const fall = smooth(p, 0, .61), scale = (93 + 57 * fall) / 150, cy = 141 + (SETTLED_CY - 141) * fall;
  const ring = smooth(p, .32, .75), spark = smooth(p, .63, .97), spin = smooth(p, 0, .81);
  const ease = still ? 0 : smooth(t, 0, 1.35);
  c.setTransform(S, 0, 0, S, 0, 0);
  c.globalAlpha = 1;
  c.globalCompositeOperation = "source-over";
  c.save();
  c.beginPath(); c.rect(0, 0, W, HY + 1); c.clip();

  // The star field is anchored to the horizon, independent of the descending eclipse.
  c.drawImage(bg.canvas, 0, 0, W, H);
  c.globalCompositeOperation = "lighter";
  c.globalAlpha = smooth(t, .18, 1.65);
  c.drawImage(trailDust.canvas, 0, 0, 800, 364);
  c.globalAlpha = 1;
  paintOrbitArcs(c, still ? null : t, 1);
  c.globalCompositeOperation = "source-over";
  c.save();
  c.translate(400, cy); c.scale(scale, scale);
  c.drawImage(disk.canvas, -425, -425, 850, 850);

  if(ease > 0){
    c.globalCompositeOperation = "lighter";

    // Coronal light and embers stay in the moving disk's local coordinates.
    for(let i = 0; i < liveRays.length; i++){
      const r = liveRays[i];
      const wave = .5 + .35 * Math.sin(t * r.speed + r.phase) + .15 * Math.sin(t * r.speed * .57 + r.phase * 1.7);
      const ang = r.a + Math.sin(t * r.swaySpeed + r.phase) * r.swayAmp;
      const len = r.len * (.74 + .52 * wave);
      const sx = Math.cos(ang) * 147, sy = Math.sin(ang) * 147;
      const ex = Math.cos(ang + r.curve * wave) * (149 + len), ey = Math.sin(ang + r.curve * wave) * (149 + len);
      const mx = Math.cos(ang + r.curve * .45) * (149 + len * .45), my = Math.sin(ang + r.curve * .45) * (149 + len * .45);
      const g = c.createLinearGradient(sx, sy, ex, ey);
      const al = r.alpha * (.45 + .95 * wave) * ease;
      g.addColorStop(0, r.warm ? "rgba(255,212,130," + (al * 1.35) + ")" : "rgba(255,132,38," + (al * 1.25) + ")");
      g.addColorStop(.38, "rgba(255,112,26," + (al * .75) + ")");
      g.addColorStop(1, "rgba(255,80,10,0)");
      c.strokeStyle = g;
      c.lineWidth = r.w;
      c.beginPath(); c.moveTo(sx, sy); c.quadraticCurveTo(mx, my, ex, ey); c.stroke();
    }

    // Layer 2: Outward-drifting coronal embers with subtle curved wake
    for(let i = 0; i < liveEmbers.length; i++){
      const e = liveEmbers[i];
      const u = (e.phase + t * e.speed) % 1;
      const alpha = smooth(u, 0, .14) * (1 - smooth(u, .58, 1)) * e.bright * ease;
      if(alpha < .015) continue;
      const dist = e.r0 + Math.pow(u, .88) * e.maxDist;
      const ang = e.a0 + e.swirl * u + Math.sin(u * e.wobbleFreq * T + e.phase * T) * e.wobble;
      const x = Math.cos(ang) * dist, y = Math.sin(ang) * dist;
      const prevU = Math.max(0, u - .022);
      const pDist = e.r0 + Math.pow(prevU, .88) * e.maxDist;
      const pAng = e.a0 + e.swirl * prevU + Math.sin(prevU * e.wobbleFreq * T + e.phase * T) * e.wobble;
      c.globalAlpha = alpha * .36;
      c.strokeStyle = e.col;
      c.lineWidth = Math.max(.45, e.r * .75);
      c.beginPath(); c.moveTo(Math.cos(pAng) * pDist, Math.sin(pAng) * pDist); c.lineTo(x, y); c.stroke();
      if(e.halo){
        c.globalAlpha = alpha * .42;
        glow(c, x, y, e.r * 5.2, [[0,"#fff2cc"],[.3,"#ff9a3880"],[1,"#ff620000"]]);
      }
      c.globalAlpha = alpha;
      dot(c, x, y, e.r * (1.05 - .35 * u), e.col);
    }
  }
  c.restore();

  if(!still){
    c.globalCompositeOperation = "lighter";
    for(let i = 0; i < orbitalMotes.length; i++){
      const m = orbitalMotes[i];
      const pose = arcPoses[m.arcIdx];
      const ang = m.a0 + t * m.omega;
      const lx = Math.cos(ang) * pose.rx, ly = Math.sin(ang) * pose.ry;
      const x = pose.cx + lx * pose.cosR - ly * pose.sinR;
      const y = pose.cy + lx * pose.sinR + ly * pose.cosR;
      const tw = .58 + .42 * Math.sin(t * m.twFreq + m.twPhase);
      const alpha = Math.min(1, m.bright * tw * pose.alphaMul);
      const tailAng = ang - (m.omega > 0 ? .042 : -.042);
      const tlx = Math.cos(tailAng) * pose.rx, tly = Math.sin(tailAng) * pose.ry;
      const tx = pose.cx + tlx * pose.cosR - tly * pose.sinR;
      const ty = pose.cy + tlx * pose.sinR + tly * pose.cosR;
      c.globalAlpha = alpha * .34;
      c.strokeStyle = m.col;
      c.lineWidth = Math.max(.45, m.r * .7);
      c.beginPath(); c.moveTo(tx, ty); c.lineTo(x, y); c.stroke();
      if(m.glint){
        c.globalAlpha = alpha * .46;
        glow(c, x, y, m.r * 5.6, [[0,"#fff5d1"],[.28,"#ff9c3f88"],[1,"#ff5a0000"]]);
      }
      c.globalAlpha = alpha;
      dot(c, x, y, m.r, m.col);
    }
  }

  c.globalAlpha = 1;
  c.globalCompositeOperation = "source-over";
  c.translate(400, cy); c.scale(scale, scale);
  if(p < .97) paintEmblem(c, p);
  else c.drawImage(emblemLayer.canvas, -400, -SETTLED_CY, W, HY + 1);
  const a = -3.02 + 2.073 * spin, rise = smooth(p, .76, .98);
  flare(c, Math.cos(a) * 150 + rise * 17, Math.sin(a) * 150 - rise * 15, 94 - 27 * spin - 23 * rise + 27 * Math.sin(rise * Math.PI));
  c.globalAlpha = spark; flare(c, 122, -149, 19);
  c.restore();
  paintWater(ring, t, ease);
}

const $ = function(id){ return document.getElementById(id); };
const app = $("app"), head = $("head"), area = $("body"), foot = $("foot");
const mediaReduce = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
function isReducedMotion(){ return Boolean(state.reduceMotion || mediaReduce.matches); }

const ambient = $("dust").getContext("2d");
ambient.drawImage(bg.canvas, 0, 0);
ambient.globalAlpha = .8;
ambient.drawImage(trailDust.canvas, 0, 0);
ambient.save();
ambient.globalAlpha = 1;
ambient.setTransform(S, 0, 0, S, 0, 0);
paintOrbitArcs(ambient, null, .8);
ambient.restore();

const RAW_ICONS = { a: 1, n: 1, x: 1, g: 1, su: 1, word: 1 };
function ico(name, w, h){
  if(w === undefined) w = 17;
  if(h === undefined) h = w;
  const href = RAW_ICONS[name] ? "#" + name : "#i-" + name;
  return '<svg aria-hidden="true" width="' + w + '" height="' + h + '"><use href="' + href + '"/></svg>';
}
function btn(act, txt, cl, attrs){
  return '<button type="button" data-act="' + act + '" class="' + (cl || "") + '"' + (attrs ? " " + attrs : "") + '>' + txt + '</button>';
}
function primaryBtn(act, label, extraAttrs){
  return btn(act, esc(label) + ico("right", 17), "primary", extraAttrs);
}
function brandHtml(){
  return '<div class="brand">' + ico("su", 31, 17) + ico("word", 57, 14) + '<span class="vers">' + esc(state.version) + '</span></div>';
}
function closeBtnHtml(){
  if(state.mode !== "replay") return "";
  return btn("close", ico("close", 15), "close-btn", 'aria-label="' + esc(state.strings.closeLabel) + '" title="' + esc(state.strings.closeLabel) + '"');
}
function providerSymbol(icon){
  if(icon === "codex") return "a";
  if(icon === "antigravity") return "n";
  if(icon === "grok") return "x";
  return "g";
}
function setupFor(id){
  if(state.providerSetups && state.providerSetups[id]) return state.providerSetups[id];
  return id === "antigravity" ? state.agySetup || null : null;
}

let page = 0, raf = 0, playing = false, elapsed = 0, zero = 0, last = 0, chapter = -1, logId = "", hiddenPause = false;
let cinematicGen = 0, eclipseTime = 0;
const starts = [0, 7400, 16600, 24400], end = starts[3];

function stopEclipseLoop(){
  cinematicGen++;
  if(raf){ cancelAnimationFrame(raf); raf = 0; }
}

function syncEnvironmentAttrs(){
  document.documentElement.lang = state.locale === "en" ? "en" : "zh-CN";
  cv.setAttribute("aria-label", state.strings.eclipseLabel);
  app.classList.toggle("reduce-motion", isReducedMotion());
  const safeLeft = Number.isFinite(state.safeLeft) && state.safeLeft > 0 ? Math.round(state.safeLeft) : 0;
  app.style.setProperty("--safe-left", safeLeft + "px");
}

function cinematic(resume = false){
  stopEclipseLoop();
  const myGen = cinematicGen;
  const still = isReducedMotion();
  const dotEl = document.querySelector("#sun i");
  function frame(t){
    eclipseTime = t;
    drawAmbient(t, still);
    if(dotEl) dotEl.style.opacity = String(smooth(t / INTRO_SECONDS, .79, 1));
  }
  const offset = resume ? eclipseTime : 0;
  frame(still ? INTRO_SECONDS : offset);
  if(still || document.hidden) return;
  const origin = performance.now();
  let lastDraw = origin;
  function run(now){
    if(myGen !== cinematicGen || page !== 0 || isReducedMotion() || document.hidden) return;
    const t = offset + (now - origin) / 1000;
    // Limit idle GPU work without restarting the animation after the logo resolves.
    if(now > lastDraw && (t < INTRO_SECONDS || now - lastDraw >= 28)){
      lastDraw = now;
      frame(t);
    }
    raf = requestAnimationFrame(run);
  }
  raf = requestAnimationFrame(run);
}

function dots(){
  return '<div class="dots">' + [0,1,2].map(function(i){
    return '<i class="' + (i === page ? "now" : i < page ? "past" : "") + '"></i>';
  }).join("") + '</div>';
}

function welcome(){
  return '<section class="welcome"><h1 aria-label="Suco">' + ico("word", 150, 36) + '</h1>' + primaryBtn("next", state.strings.next) + '</section>';
}

function demoChapters(){
  const s = state.strings;
  return {
    names: [s.demoDirectTab, s.demoDelegateTab, s.demoSwitchTab],
    heads: [s.demoDirectTitle, s.demoDelegateTitle, s.demoSwitchTitle],
    subs: [s.demoDirectDesc, s.demoDelegateDesc, s.demoSwitchDesc]
  };
}

function movie(){
  const d = demoChapters();
  const s = state.strings;
  const icons = ["reply", "work", "swap"];
  return '<section class="demo"><nav aria-label="' + esc(s.demoNavLabel) + '">' +
    d.names.map(function(name, i){
      return '<button type="button" data-act="part' + i + '" id="ch' + i + '">' + ico(icons[i], 15) + esc(name) + '<span class="track"><i id="fill' + i + '"></i></span></button>';
    }).join("") +
    '</nav><h2 id="title"></h2><p id="desc"></p><div class="chat"><div class="log"><div class="stack" id="stack"></div></div>' +
    '<div class="composer">' +
      '<div class="draft" id="draft"></div>' +
      '<div class="toolbar" aria-hidden="true">' +
        '<div class="tb-left">' +
          '<span class="tb-ico">' + ico("attach", 15) + '</span>' +
          '<span class="tb-ico">' + ico("at", 15) + '</span>' +
          '<span class="tb-perm">' + ico("lock", 14) + '<span>' + esc(s.demoPermission) + '</span>' + ico("down", 11) + '</span>' +
        '</div>' +
        '<div class="tb-right">' +
          '<div class="pick" id="model"></div>' +
          '<span class="send" id="arrow">' + ico("send", 15) + '</span>' +
        '</div>' +
      '</div>' +
      '<div id="pop"></div>' +
    '</div></div></section>';
}

function modelHeader(i, role){
  return '<div class="key">' + ico(i ? "n" : "a", 17) + (i ? "Neon" : "Astra") + (role ? "<small>" + esc(role) + "</small>" : "") + '</div>';
}
function say(i, txtHtml, role, extra){
  return '<div class="entry">' + modelHeader(i, role || "") + (txtHtml ? '<div class="line">' + txtHtml + '</div>' : "") + (extra || "") + '</div>';
}
function userBubble(txtHtml){ return '<div class="user">' + txtHtml + '</div>'; }
function tag(m, active){
  return '<span class="label ' + (active ? "active" : "") + '">' + ico("n", 14) + 'Neon' + (m ? ico(m === 1 ? "reply" : "work", 13) : "") + '</span>';
}
function taskCard(done){
  const s = state.strings;
  return '<div class="row task"><div class="key">' + ico("n", 15) + 'Neon <small>' + esc(s.demoDelegateTab) + '</small> · ' + esc(s.demoTaskLabel) + '</div><span class="status ' + (done ? "" : "attention") + '">' + ico(done ? "check" : "clock", 13) + esc(done ? s.demoTaskDone : s.demoTaskRunning) + '</span></div>';
}
function swatchBackdrop(dark){
  const stroke1 = dark ? "rgba(255,176,110,.2)" : "rgba(176,96,40,.17)";
  const stroke2 = dark ? "rgba(255,156,84,.1)" : "rgba(176,96,40,.085)";
  const arcGlow = dark ? "rgba(255,196,136,.32)" : "rgba(196,104,36,.24)";
  const dotCol = dark ? "rgba(255,222,174,.52)" : "rgba(182,92,30,.36)";
  if(dark){
    return '<svg class="sw-bg" viewBox="0 0 240 72" preserveAspectRatio="xMidYMid slice" aria-hidden="true">' +
      '<g fill="none">' +
        '<ellipse cx="212" cy="82" rx="148" ry="44" transform="rotate(-14 212 82)" stroke="' + stroke1 + '" stroke-width=".75"/>' +
        '<ellipse cx="218" cy="86" rx="194" ry="62" transform="rotate(-14 218 86)" stroke="' + stroke2 + '" stroke-width=".65"/>' +
        '<path d="M92 74 Q168 38 242 26" stroke="' + arcGlow + '" stroke-width=".85"/>' +
      '</g>' +
      '<circle cx="196" cy="18" r="1.15" fill="' + dotCol + '"/>' +
      '<circle cx="38" cy="16" r=".85" fill="' + dotCol + '" opacity=".65"/>' +
    '</svg>';
  }
  return '<svg class="sw-bg" viewBox="0 0 240 72" preserveAspectRatio="xMidYMid slice" aria-hidden="true">' +
    '<g fill="none">' +
      '<ellipse cx="28" cy="82" rx="148" ry="44" transform="rotate(-14 28 82)" stroke="' + stroke1 + '" stroke-width=".75"/>' +
      '<ellipse cx="22" cy="86" rx="194" ry="62" transform="rotate(-14 22 86)" stroke="' + stroke2 + '" stroke-width=".65"/>' +
      '<path d="M-2 30 Q72 22 148 74" stroke="' + arcGlow + '" stroke-width=".85"/>' +
    '</g>' +
    '<circle cx="44" cy="18" r="1.1" fill="' + dotCol + '"/>' +
    '<circle cx="204" cy="54" r=".85" fill="' + dotCol + '" opacity=".6"/>' +
  '</svg>';
}
function sampleSwatch(dark, more){
  const s = state.strings;
  return '<div class="swatch ' + (dark ? "dark" : "") + '">' +
    swatchBackdrop(dark) +
    '<div class="sw-actions">' +
      (more ? '<span class="sw-sec">' + esc(s.demoSwatchSecondary) + '</span>' : "") +
      '<span class="sw-pri">' + esc(s.demoSwatchPrimary) + ico("right", 12) + '</span>' +
    '</div>' +
  '</div>';
}
const SCENE_TIMES = [0, 3920, 4800, 11000, 11700, 12700, 14300, 18800, 20900, 21900];
function buildScenes(){
  const s = state.strings;
  const pair = '<div class="preview">' + sampleSwatch(false, false) + sampleSwatch(true, false) + '</div>';
  const pairMore = '<div class="preview has-more">' + sampleSwatch(false, true) + sampleSwatch(true, true) + '</div>';
  const joined = '<div class="switchlog">' + ico("swap", 15) + esc(s.demoSwitchLog) + ' ' + ico("n", 16) + '<b>Neon</b></div>';
  return [
    say(0, esc(s.demoMsg1Prefix) + '<span style="color:#ffae6c">' + esc(s.demoMsg1Accent) + '</span>' + esc(s.demoMsg1Suffix)),
    userBubble(tag(1, false) + esc(s.demoMsg2User)),
    say(1, esc(s.demoMsg3Neon), s.demoTurnOnly),
    userBubble(tag(2, false) + esc(s.demoMsg4User)),
    taskCard(false),
    say(0, esc(s.demoMsg5Astra), "", '<div class="preview">' + sampleSwatch(false, false) + '</div>'),
    say(0, esc(s.demoMsg6Astra), "", pair),
    joined,
    userBubble(esc(s.demoMsg7User)),
    say(1, esc(s.demoMsg8Neon), "", pairMore)
  ];
}

function paintLog(t, force){
  let index = 0;
  for(let i = 1; i < SCENE_TIMES.length; i++){ if(t >= SCENE_TIMES[i]) index = i; }
  if(logId === index && !force) return;
  const stack = $("stack");
  if(!stack) return;
  const scenes = buildScenes();
  const before = stack.getBoundingClientRect().height;
  const list = scenes.slice(0, index + 1);
  if(index >= 6){ list[4] = taskCard(true); list[5] = ""; }
  if(index >= 7) list[4] = "";
  stack.innerHTML = list.join("");
  const diff = stack.getBoundingClientRect().height - before;
  if(!force && !isReducedMotion() && index > 0 && stack.animate){
    stack.getAnimations().forEach(function(a){ a.cancel(); });
    if(diff > 2) stack.animate([{ transform: "translateY(" + diff + "px)" }, { transform: "translateY(0)" }], { duration: 360, easing: "cubic-bezier(.23,1,.32,1)" });
    if(stack.lastElementChild) stack.lastElementChild.animate([{ opacity: .15, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 290, easing: "cubic-bezier(.23,1,.32,1)" });
  }
  logId = index;
}

function put(id, html){
  const el = $(id);
  if(el && el.dataset.val !== html){ el.innerHTML = html; el.dataset.val = html; }
}
function popLine(icon, name, choice, detail){
  return '<div class="row ' + (choice ? "chosen" : "") + '"><div class="flex">' + (icon === "@" ? '<span class="symbolAt">@</span>' : ico(icon, 16)) + esc(name) + '</div>' + (detail ? "<small>" + esc(detail) + "</small>" : choice ? ico("check", 14) : "") + '</div>';
}
function popHtml(kind, selected){
  if(!kind) return "";
  const s = state.strings;
  const items = kind === "list"
    ? popLine("n", "Gemini 4 Neon", true, s.demoPopupAuto)
    : kind === "who"
      ? popLine("a", "GPT-6.3 Astra", !selected) + popLine("n", "Gemini 4 Neon", selected)
      : popLine("@", s.demoPopupAuto, selected === 0) + popLine("reply", s.demoDirectTab, selected === 1) + popLine("work", s.demoDelegateTab, selected === 2);
  return '<div class="popup' + (kind === "who" ? " pop-right" : "") + '">' + items + '</div>';
}
function setPopup(kind, select, force){
  if(select === undefined) select = 0;
  const el = $("pop");
  if(!el) return;
  const key = kind + ":" + select + ":" + state.locale;
  if(el.dataset.key === key && !force) return;
  if(!force && el.dataset.kind === kind && kind && el.dataset.locale === state.locale && el.firstElementChild){
    const chosen = kind === "who" ? Number(select) : select;
    Array.from(el.firstElementChild.children).forEach(function(row, i){
      row.classList.toggle("chosen", i === chosen);
      const hasCheck = row.lastElementChild && row.lastElementChild.matches && row.lastElementChild.matches("svg");
      if(i === chosen && !hasCheck) row.insertAdjacentHTML("beforeend", ico("check", 14));
      else if(i !== chosen && hasCheck) row.lastElementChild.remove();
    });
  } else {
    el.innerHTML = popHtml(kind, select);
  }
  el.dataset.key = key;
  el.dataset.kind = kind;
  el.dataset.locale = state.locale;
}
function typed(text, f){
  const len = Math.max(0, Math.min(text.length, Math.floor(text.length * f)));
  return '<span class="' + (len < text.length ? "cursor" : "") + '">' + esc(text.slice(0, len)) + '</span>';
}
function show(t, force){
  elapsed = Math.max(0, Math.min(end, t));
  t = elapsed;
  const m = t < starts[1] ? 0 : t < starts[2] ? 1 : 2;
  const dInfo = demoChapters();
  if(m !== chapter || force){
    chapter = m;
    put("title", esc(dInfo.heads[m]));
    put("desc", esc(dInfo.subs[m]));
    [0,1,2].forEach(function(i){
      const ch = $("ch" + i);
      if(ch) ch.setAttribute("aria-pressed", String(i === m));
    });
  }
  for(let i = 0; i < 3; i++){
    const f = $("fill" + i);
    if(f) f.style.transform = "scaleX(" + clamp((t - starts[i]) / (starts[i + 1] - starts[i])) + ")";
  }
  paintLog(t, Boolean(force));
  const s = state.strings;
  let draft = "", menu = "", sel = 0, focus = false, send = false, press = false;
  if(m < 2){
    const at = m ? 7570 : 410, submit = m ? 11000 : 3920, x = t - at;
    if(x >= 0 && t < submit){
      if(x < 780){ draft = '<span class="cursor">@</span>'; menu = "list"; }
      else if(x < 2180){ draft = tag(x > 1450 ? m + 1 : 0, true); if(x >= 975){ menu = "mode"; sel = x > 1450 ? m + 1 : 0; } }
      else draft = tag(m + 1, false) + typed(m ? s.demoMsg4User : s.demoMsg2User, (x - 2180) / 780);
      send = x >= 2200;
      press = t > submit - 155;
    }
  } else {
    if(t >= 16950 && t < 18800){ menu = "who"; sel = Number(t >= 17820); focus = true; }
    if(t >= 19000 && t < 20900){ draft = typed(s.demoMsg7User, (t - 19000) / 1380); send = true; press = t > 20740; }
  }
  const n = t >= 18800;
  put("draft", draft || '<span class="empty">' + esc(s.demoPlaceholder) + '</span>');
  put("model", ico(n ? "n" : "a", 14) + (n ? "Neon" : "Astra") + ico("down", 12));
  const modelEl = $("model");
  if(modelEl) modelEl.classList.toggle("active", focus);
  const arrowEl = $("arrow");
  if(arrowEl) arrowEl.className = "send" + (send ? " live" : "") + (press ? " press" : "");
  setPopup(menu, sel, Boolean(force));
}
function controls(){
  if(page !== 1) return;
  const s = state.strings;
  app.classList.toggle("paused", !playing && elapsed < end);
  put("toggle", playing ? ico("pause", 14) + esc(s.pause) : elapsed >= end ? ico("restart", 15) + esc(s.replay) : ico("play", 14) + esc(s.play));
  const rep = $("replay");
  if(rep) rep.style.display = elapsed >= end ? "none" : "flex";
}
function tick(now){
  if(page !== 1 || !playing) return;
  if(now - last >= 26){ show(now - zero, false); last = now; }
  if(elapsed >= end){ playing = false; controls(); return; }
  raf = requestAnimationFrame(tick);
}
function pauseDemo(){ cancelAnimationFrame(raf); playing = false; controls(); }
function startDemo(t, auto){
  if(auto === undefined) auto = true;
  pauseDemo(); last = 0; show(t, true);
  playing = auto && !isReducedMotion();
  zero = performance.now() - t;
  controls();
  if(playing) raf = requestAnimationFrame(tick);
}

/* Step 3: Real Local Provider Detection & Guided Setup */
let providerRunners = new Map();
let providerRaf = 0;
let lastProviderStructureKey = "";
let openedId = null;
let frozenOrder = null;
let lastRenderedOrder = [];
let lastNonCheckingState = new Map();
let hideNoticeLocally = false;
let lastServerNotice = null;
let copyTimers = new Map();
let copySeq = 0;
let latestCopyReqByProvider = new Map();
let activeGuide = null;
let lastEscapeAt = -999;

function clearCopyTimers(){
  copyTimers.forEach(function(id){ clearTimeout(id); });
  copyTimers.clear();
}

function stopProviderLoop(){
  cancelAnimationFrame(providerRaf);
  providerRaf = 0;
}

function providersSectionHtml(){
  return '<section class="agent" id="agent"></section>';
}

function createParticleRunner(rowEl, index, providerId){
  const cn = rowEl.querySelector("canvas");
  const ctx = cn ? cn.getContext("2d") : null;
  const seal = rowEl.querySelector(".seal");
  const nameEl = rowEl.querySelector(".key");
  const copyEl = rowEl.querySelector(".copy");
  const circ = seal ? seal.querySelector("circle") : null;
  const check = seal ? seal.querySelector("path") : null;
  if(!cn || !ctx || !seal || !nameEl) return null;
  let sSeed = 96843 + index * 7800;
  for(let k = 0; k < providerId.length; k++) sSeed = (Math.imul(sSeed, 31) + providerId.charCodeAt(k)) >>> 0;
  const rand = rng(sSeed);
  const rnd = function(){ return rand() + rand() + rand() - 1.5; };
  const colors = ["#9cf4c0", "#81e6ae", "#c9ffe3", "#57c28e", "#b4efce", "#ffdfa5"];
  const dust = Array.from({ length: 1220 }, function(_, j){
    const fine = j < 890;
    return {
      x: Math.pow(rand(), .83),
      group: Math.floor(rand() * 4),
      amp: .59 + .8 * rand(),
      off: rnd() * (fine ? 3.1 : 16.8),
      lifetime: .69 + rand() * .33,
      delay: rand() * .20,
      drift: rnd() * 6.2,
      phase: rand() * T,
      radius: (fine ? .2 : .24) + Math.pow(rand(), 3) * (fine ? .55 : .94),
      br: .28 + rand() * .7,
      shine: rand() > .974,
      clr: colors[Math.floor(rand() * 5.16)],
      spin: rand() < .5 ? -1 : 1
    };
  });
  const release = Array.from({ length: 74 }, function(){
    return {
      a: rand() * T,
      dist: 10 + Math.pow(rand(), 1.45) * 34,
      r: .22 + rand() * .6,
      delay: rand() * .18,
      life: .31 + rand() * .31,
      clr: colors[Math.floor(rand() * 5)]
    };
  });

  let width = 0, height = 0, x0 = 0, x1 = 0, cy = 0, scale = 1, ratio = 2, lastT = -999;

  function pDot(x, y, r, col){ ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, r, 0, T); ctx.fill(); }
  function pGlow(x, y, rx, ry, stops){
    ctx.save(); ctx.translate(x, y); ctx.scale(rx, ry);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    for(let i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
    ctx.fillStyle = g; ctx.fillRect(-1, -1, 2, 2); ctx.restore();
  }

  function size(){
    const r = cn.getBoundingClientRect();
    const sRect = seal.getBoundingClientRect();
    const nRect = nameEl.getBoundingClientRect();
    if(!r.width || !r.height) return;
    width = r.width; height = r.height;
    ratio = Math.max(2, Math.min(3, window.devicePixelRatio || 2));
    cn.width = Math.round(width * ratio);
    cn.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    x1 = sRect.left + sRect.width / 2 - r.left;
    cy = sRect.top + sRect.height / 2 - r.top;
    const textEnd = Math.min(nRect.right - r.left + 6, x1 - 22);
    x0 = Math.max(40, textEnd);
    scale = clamp((x1 - x0) / 156);
    lastT = -999;
  }

  function clearCanvas(){
    if(width && height) ctx.clearRect(0, 0, width, height);
    lastT = -999;
  }

  function paintReady(time, quiet){
    if(!width) size();
    if(!width) return false;
    const t = quiet ? 1.61 : time;
    if(t < 0){
      clearCanvas();
      if(circ) circ.style.strokeDashoffset = "100";
      if(check) check.style.strokeDashoffset = "100";
      seal.style.transform = "scale(1)";
      if(copyEl) copyEl.style.opacity = "0.72";
      return true;
    }
    if(t === lastT || (t > 1.53 && lastT > 1.53)) return false;
    lastT = t;
    ctx.clearRect(0, 0, width, height);
    const flash = smooth(t, .37, .68) * (1 - smooth(t, .68, 1.14));
    const burst = smooth(t, .4, .68) * (1 - smooth(t, .68, 1.08));
    seal.style.transform = "scale(" + (1 + burst * .16) + ")";
    if(circ) circ.style.strokeDashoffset = String(100 * (1 - smooth(t, 0, .29)));
    if(check) check.style.strokeDashoffset = String(100 * (1 - smooth(t, .19, .49)));
    if(copyEl) copyEl.style.opacity = String(.72 + .28 * smooth(t, 0, .24));
    if(t >= 1.53 || t <= 0) return false;

    ctx.save(); ctx.globalCompositeOperation = "lighter";
    const soft = smooth(t, .02, .30) * (1 - smooth(t, .63, 1.22));
    const w = Math.max(12, x1 - x0);
    ctx.globalAlpha = .70 * soft;
    pGlow(x0 + w * (.51 + .39 * smooth(t, .1, .86)), cy, w * .76, 35, [[0,"#3eb27c54"],[.55,"#278e5d24"],[1,"#165d4000"]]);
    ctx.globalAlpha = flash * .73;
    pGlow(x1, cy, 47, 32, [[0,"#6adc9f58"],[.24,"#3cd18235"],[.62,"#279e6122"],[1,"#11996100"]]);
    ctx.beginPath(); ctx.rect(x0, 0, w + 9, height); ctx.clip();
    const span = Math.min(1, .52 + scale * .53);
    const phase = 1.5 * t + index * .87;
    for(let j = 0; j < dust.length; j++){
      const p = dust[j], k = (t - p.delay) / p.lifetime;
      if(k <= 0 || k >= 1) continue;
      const q = 1 - Math.pow(1 - k * k, 2);
      const u = p.x + (1 - p.x) * q;
      const env = Math.sin(Math.PI * u);
      const a = smooth(k, 0, .22) * (1 - smooth(k, .67, 1)) * smooth(u, 0, .24) * (1 - smooth(u, .91, .992));
      if(a < .012) continue;
      const x = x0 + u * w;
      const phi = (u * 1.35 + .25) * Math.PI + phase;
      const ribbon = p.group === 0 ? Math.sin(phi) * 13 : p.group === 1 ? Math.sin(phi + .32) * 11 : p.group === 2 ? Math.sin(phi + 1.59) * 9 : Math.sin(phi + 3.25) * 9;
      const y = cy + ((ribbon * p.amp + p.off + Math.sin(p.phase + 4.7 * k) * p.drift) * Math.pow(env, .73) + p.spin * Math.sin(k * Math.PI) * 1.5) * span;
      const salpha = clamp((1 - Math.abs(y - cy) / 32) * 2.1);
      if(salpha <= 0) continue;
      const lum = a * p.br * salpha * (1 - .52 * smooth(u, .76, .98)) * (.60 + .40 * Math.pow(Math.sin(p.phase + 4.6 * k), 2)) * (.51 + .49 * scale) * (.56 + .44 * scale) * (1 - .37 * smooth(k, .35, .78));
      if(p.shine){
        ctx.globalAlpha = .33 * lum;
        pGlow(x, y, 5.6, 4.8, [[0,"#bbffce"],[.22,"#60da9a9c"],[1,"#44b37800"]]);
      }
      ctx.globalAlpha = lum;
      ctx.fillStyle = p.clr;
      const r = p.radius * (.82 + .18 * scale);
      ctx.beginPath(); ctx.ellipse(x, y, r * (1 + .85 * k), r, .16 * Math.cos(phi), 0, T); ctx.fill();
    }
    ctx.restore();
    ctx.save(); ctx.globalCompositeOperation = "lighter";
    for(let j = 0; j < release.length; j++){
      const p = release[j], k = (t - .54 - p.delay) / p.life;
      if(k <= 0 || k >= 1) continue;
      const dist = 6 + p.dist * (1 - Math.pow(1 - k, 2.18));
      const x = x1 + dist * Math.cos(p.a), y = cy + dist * .73 * Math.sin(p.a);
      if(x > x1 + 10 && Math.abs(y - cy) < 9) continue;
      ctx.globalAlpha = .8 * smooth(k, 0, .15) * (1 - smooth(k, .16, 1));
      pDot(x, y, p.r * (1 - .53 * k), p.clr);
    }
    ctx.restore();
    return true;
  }

  size();
  return {
    id: providerId,
    row: rowEl,
    state: "ready",
    readyStartAt: 0,
    size: size,
    clearCanvas: clearCanvas,
    paintReady: paintReady
  };
}

function readySealSvg(){
  return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"><circle cx="8" cy="8" r="6" pathLength="100" stroke-dasharray="100" transform="rotate(-90 8 8)"/><path d="m5.35 8 1.85 1.85 3.65-4" pathLength="100" stroke-dasharray="100" stroke-linejoin="round"/></svg>';
}

function isExpandableState(st){
  return st === "not_installed" || st === "not_logged_in" || st === "version_too_old";
}

function orderedProviders(items){
  if(!frozenOrder || !frozenOrder.length) return items;
  const byId = new Map();
  items.forEach(function(item){ byId.set(item.id, item); });
  const list = [];
  frozenOrder.forEach(function(id){
    const hit = byId.get(id);
    if(hit){ list.push(hit); byId.delete(id); }
  });
  byId.forEach(function(item){ list.push(item); });
  return list;
}

function syncStep3Transitions(isPageEntry){
  if(state.recheckNotice !== lastServerNotice){
    lastServerNotice = state.recheckNotice;
    hideNoticeLocally = false;
  }
  if(isPageEntry){
    openedId = null;
    frozenOrder = null;
    lastRenderedOrder = [];
    lastNonCheckingState.clear();
    hideGuide(false);
    state.providers.forEach(function(item){
      if(item.state !== "checking") lastNonCheckingState.set(item.id, item.state);
    });
    return;
  }

  if(state.checkingAny){
    if(!frozenOrder && lastRenderedOrder.length) frozenOrder = lastRenderedOrder.slice();
  } else {
    frozenOrder = null;
  }

  const byId = new Map();
  state.providers.forEach(function(item){
    byId.set(item.id, item);
    const prevSettled = lastNonCheckingState.get(item.id);
    const setup = setupFor(item.id);
    if(setup && (setup.action === "cancel" || prevSettled !== item.state)){
      openedId = openedId === item.id ? null : openedId;
    } else if(prevSettled === "not_installed" && item.state === "not_logged_in"){
      openedId = item.id;
    }
    if(item.state !== "checking"){
      lastNonCheckingState.set(item.id, item.state);
    }
  });

  if(openedId){
    const current = byId.get(openedId);
    if(!current || (current.state !== "checking" && !isExpandableState(current.state))){
      openedId = null;
    }
  }

  // R2-4: Auto-close stale setup guide when provider settles into a different state (keep open during transient checking).
  if(activeGuide){
    const guideRow = byId.get(activeGuide.providerId);
    if(!guideRow || (guideRow.state !== "checking" && guideRow.state !== activeGuide.state)){
      hideGuide(false);
    }
  }
}

function providerStructureKey(s, list, notice){
  return JSON.stringify({
    loaded: s.providersLoaded,
    error: s.providersError,
    locale: s.locale,
    mode: s.mode,
    reduced: isReducedMotion(),
    hasReady: s.hasReady,
    checkingAny: s.checkingAny,
    canRecheck: s.canRecheck,
    summaryKind: s.summaryKind,
    summaryTitle: s.summaryTitle,
    summarySubtitle: s.summarySubtitle,
    providerSetups: s.providerSetups || null,
    agySetup: s.agySetup,
    notice: notice,
    openedId: openedId,
    rows: list.map(function(p){
      return [p.id, p.name, p.icon, p.state, p.meta, p.detail, p.setupCommand, lastNonCheckingState.get(p.id) || ""];
    })
  });
}

function startProviderLoop(){
  if(providerRaf || page !== 2) return;
  function step(now){
    if(page !== 2){ providerRaf = 0; return; }
    const quiet = isReducedMotion();
    let keepGoing = false;
    providerRunners.forEach(function(r){
      if(r.state === "ready"){
        const elapsedSec = (now - r.readyStartAt) / 1000;
        const active = r.paintReady(elapsedSec, quiet);
        if(active && !quiet) keepGoing = true;
      }
    });
    if(keepGoing) providerRaf = requestAnimationFrame(step);
    else providerRaf = 0;
  }
  providerRaf = requestAnimationFrame(step);
}

function providerItemHtml(item){
  const s = state.strings;
  const sym = providerSymbol(item.icon);
  const pending = item.state === "checking";
  const expanded = openedId === item.id && !pending && isExpandableState(item.state);
  const prevSettled = lastNonCheckingState.get(item.id);

  const setup = setupFor(item.id);
  if(setup && setup.action === "cancel"){
    return '<div class="list-item"><div class="provider"><span class="key">' + ico(sym, 22) +
      '<span class="who"><span class="provider-name">' + esc(item.name) + '</span></span></span>' +
      '<i class="wait"></i>' + btn("providerSetup", esc(setup.label), "cta", 'data-provider="' + esc(item.id) + '" data-action="cancel"' + (setup.disabled ? " disabled" : "")) +
      '</div><div role="status" class="instructions">' + esc(setup.message) + '</div></div>';
  }

  if(item.state === "ready"){
    // R2-5: Under reduced motion, render ready row as non-interactive static status (no button, tab stop, or replay hint).
    if(isReducedMotion()){
      const staticLabel = item.meta ? item.name + " (" + item.meta + ") · " + item.statusLabel : item.name + " · " + item.statusLabel;
      return '<div class="list-item"><div class="provider is-static" role="group" data-row="' + esc(item.id) + '" aria-label="' + esc(staticLabel) + '">' +
        '<canvas aria-hidden="true"></canvas>' +
        '<span class="key">' + ico(sym, 22) + '<span class="who"><span class="provider-name">' + esc(item.name) + '</span></span></span>' +
        '<span class="state"><span class="seal">' + readySealSvg() + '</span><span class="copy">' + esc(s.statusReadyShort) + '</span></span>' +
        '</div></div>';
    }
    const replayAria = s.replayRowTemplate.replace("__NAME__", item.name).replace("__STATUS__", item.statusLabel);
    const titleText = item.meta ? item.name + " (" + item.meta + ") · " + replayAria : replayAria;
    return '<div class="list-item"><button type="button" class="provider" data-row="' + esc(item.id) + '" data-act="replayRow" data-provider="' + esc(item.id) + '" title="' + esc(titleText) + '" aria-label="' + esc(replayAria) + '">' +
      '<canvas aria-hidden="true"></canvas>' +
      '<span class="key">' + ico(sym, 22) + '<span class="who"><span class="provider-name">' + esc(item.name) + '</span></span></span>' +
      '<span class="state"><span class="seal">' + readySealSvg() + '</span><span class="copy">' + esc(s.statusReadyShort) + '</span></span>' +
      '</button></div>';
  }

  if(item.state === "disabled"){
    return '<div class="list-item is-disabled"><div class="provider is-static" role="group" aria-label="' + esc(item.name + " " + item.statusLabel) + '">' +
      '<span class="key">' + ico(sym, 22) + '<span class="who"><span class="provider-name">' + esc(item.name) + '</span><span class="mini">' + esc(s.statusDisabledMini) + '</span></span></span>' +
      '<span class="state tone-muted">' + ico("minus", 14) + '<span>' + esc(item.statusLabel) + '</span></span>' +
      '</div></div>';
  }

  const mini = pending
    ? ""
    : item.state === "error"
      ? s.statusError
      : item.state === "not_logged_in"
        ? s.statusNotLoggedInMini
        : item.state === "version_too_old"
          ? s.statusVersionTooOldShort
          : item.state === "not_installed"
            ? s.statusNotInstalled
            : "";

  const logo = '<span class="key">' + ico(sym, 22) + '<span class="who"><span class="provider-name">' + esc(item.name) + '</span>' + (mini ? '<span class="mini">' + esc(mini) + '</span>' : "") + '</span></span>';

  if(pending){
    const slotOpened = openedId === item.id;
    const right = slotOpened ? "" : '<span class="state waiting"><i class="wait"></i>' + esc(s.statusChecking) + '</span>';
    let slot = "";
    if(slotOpened){
      const tpl = prevSettled === "not_logged_in"
        ? s.checkingLoginTemplate
        : prevSettled === "not_installed"
          ? s.checkingInstallTemplate
          : s.checkingGenericTemplate;
      slot = '<div class="checkingSlot"><span class="wait"></span>' + esc(tpl.replace("__NAME__", item.name)) + '</div>';
    }
    return '<div class="list-item' + (slotOpened ? " open" : "") + '"><button type="button" class="provider" disabled aria-expanded="' + String(slotOpened) + '">' + logo + right + '</button>' + slot + '</div>';
  }

  if(item.state === "error"){
    const disabledAttr = !state.canRecheck || state.checkingAny ? " disabled" : "";
    const detailHtml = item.detail ? '<div class="error-detail">' + esc(item.detail) + '</div>' : "";
    return '<div class="list-item"><button type="button" class="provider" data-act="recheckProvider" data-provider="' + esc(item.id) + '"' + disabledAttr + '>' +
      logo + '<span class="cta warn">' + esc(s.retry) + ico("restart", 13) + '</span>' +
      '</button>' + detailHtml + '</div>';
  }

  const isLogin = item.state === "not_logged_in";
  const isUpgrade = item.state === "version_too_old";
  const ctaClass = "cta" + (isLogin || isUpgrade ? " auth" : "");
  const ctaBody = expanded
    ? esc(s.collapseAction) + ico("down", 13)
    : isLogin
      ? esc(s.loginAction) + ico("right", 14)
      : isUpgrade
        ? esc(s.upgradeAction) + ico("right", 14)
        : esc(s.installAction) + ico("dl", 14);

  let more = "";
  if(expanded){
    const prompt = isLogin
      ? s.loginCmdPrompt
      : isUpgrade
        ? s.upgradeCmdPromptTemplate.replace("__NAME__", item.name)
        : (item.setupHint || "");
    const guideLabel = isLogin ? s.loginGuideBtn : isUpgrade ? s.upgradeGuideBtn : s.installGuideBtn;
    const detailLine = (isUpgrade || isLogin) && item.detail
      ? '<div class="inst-detail">' + esc(item.detail) + '</div>'
      : "";
    const terminalHtml = item.setupCommand
      ? '<div class="terminal"><code>' + esc(item.setupCommand) + '</code>' +
        btn("copySetup", ico("copy", 14) + esc(s.copyCommand), "", 'data-provider="' + esc(item.id) + '"') +
        '</div>'
      : "";
    more = '<div class="instructions">' +
      '<div>' + esc(prompt) + '</div>' +
      detailLine +
      terminalHtml +
      '<div class="actions">' + btn("openGuide", ico("book", 14) + esc(guideLabel), "tiny", 'data-provider="' + esc(item.id) + '"') + '</div>' +
      '</div>';
  }

  if(setup && (isLogin ? setup.action === "login" : item.state === "not_installed" && setup.action === "install")){
    const disabled = state.checkingAny || setup.disabled ? " disabled" : "";
    const toggle = item.setupCommand ? btn("toggleRow", esc(expanded ? s.collapseAction : setup.manual), "tiny",
      'data-provider="' + esc(item.id) + '" aria-expanded="' + String(expanded) + '"' + disabled) : "";
    const primary = btn("providerSetup", esc(setup.label), "cta auth", 'data-provider="' + esc(item.id) + '" data-action="' + setup.action + '"' + disabled);
    const feedback = setup.message ? '<div role="status" class="instructions">' + esc(setup.message) + '</div>' : "";
    return '<div class="list-item"><div class="provider">' + logo + '<div class="actions">' + toggle + primary + '</div></div>' + feedback + more + '</div>';
  }
  return '<div class="list-item' + (expanded ? " open" : "") + '">' +
    '<button type="button" class="provider" data-act="toggleRow" data-provider="' + esc(item.id) + '"' + (state.checkingAny ? " disabled" : "") + ' aria-expanded="' + String(expanded) + '">' +
    logo + '<span class="' + ctaClass + '">' + ctaBody + '</span>' +
    '</button>' + more + '</div>';
}

function renderProviders(isPageEntry){
  if(page !== 2) return;
  const el = $("agent");
  if(!el) return;

  syncStep3Transitions(isPageEntry);
  const list = orderedProviders(state.providers);
  lastRenderedOrder = list.map(function(item){ return item.id; });
  const effectiveNotice = hideNoticeLocally ? null : state.recheckNotice;

  const nextKey = providerStructureKey(state, list, effectiveNotice);
  if(!isPageEntry && nextKey === lastProviderStructureKey) return;
  lastProviderStructureKey = nextKey;

  const oldBoxRect = !isPageEntry && el.querySelector(".inset") ? el.querySelector(".inset").getBoundingClientRect() : null;
  const prevStates = new Map();
  providerRunners.forEach(function(r, id){
    prevStates.set(id, { state: r.state, readyStartAt: r.readyStartAt });
  });
  stopProviderLoop();
  clearCopyTimers();
  providerRunners.clear();

  const s = state.strings;
  const r = state.hasReady;
  const devClass = state.summaryKind === "ready" ? "device good" : state.summaryKind === "error" ? "device bad" : "device";
  const devIcon = state.summaryKind === "ready" ? "check" : state.summaryKind === "error" ? "warn" : "laptop";

  const banner = state.providersError
    ? '<div class="provider-banner">' + esc(state.providersError) + '</div>'
    : "";

  let insetInner = "";
  if(!state.providersLoaded){
    insetInner = banner + '<div class="provider-empty"><span class="wait"></span><span>' + esc(s.statusChecking) + '</span></div>';
  } else if(!list.length){
    insetInner = banner + '<div class="provider-empty">' + esc(s.noProviders) + '</div>';
  } else {
    insetInner = banner + list.map(providerItemHtml).join("");
  }

  const primaryAction = r ? primaryBtn("begin", s.start, 'id="begin"' + (state.checkingAny ? " disabled" : "")) : "";
  const retryAction = btn("recheck", ico("restart", 15) + esc(s.recheck), "recheck", 'id="recheck"' + (state.canRecheck && !state.checkingAny ? "" : " disabled"));
  const noticeHtml = effectiveNotice && !r && !state.checkingAny ? '<span class="hint">' + esc(effectiveNotice) + '</span>' : "";
  const footerControls = r && !openedId
    ? primaryAction + retryAction
    : '<div class="utility">' + primaryAction + retryAction + noticeHtml + '</div>';

  el.classList.toggle("opened", openedId !== null);
  el.innerHTML =
    '<div class="' + devClass + '">' + ico(devIcon, 29) + '</div>' +
    '<h2>' + esc(state.summaryTitle) + '</h2>' +
    '<p>' + esc(state.summarySubtitle) + '</p>' +
    '<div id="providers" class="inset">' + insetInner + '</div>' +
    footerControls;

  if(oldBoxRect && !isReducedMotion() && el.animate){
    const panel = $("providers");
    const h = el.querySelector("h2");
    const newTop = panel ? panel.getBoundingClientRect().top : oldBoxRect.top;
    const dY = oldBoxRect.top - newTop;
    if(Math.abs(dY) > 1){
      const delta = Math.max(-12, Math.min(dY, 12));
      const opts = { duration: 300, easing: "cubic-bezier(.23,.9,.29,1)" };
      const move = function(node){
        if(node && node.animate) node.animate([{ transform: "translateY(" + delta + "px)", opacity: .65 }, { transform: "none", opacity: 1 }], opts);
      };
      move(panel);
      move(h);
      move(el.querySelector("p"));
      const dev = el.querySelector(".device");
      if(dev && dev.animate) dev.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }], opts);
      move(el.querySelector(".utility"));
      Array.from(el.children).forEach(function(ch){ if(ch.tagName === "BUTTON") move(ch); });
    }
  }

  const now = performance.now();
  let readyIndex = 0;
  const rowEls = Array.from(el.querySelectorAll("[data-row]"));
  list.forEach(function(item, idx){
    if(item.state !== "ready") return;
    const rowEl = rowEls.find(function(node){ return node.dataset.row === item.id; });
    if(!rowEl) return;
    const runner = createParticleRunner(rowEl, idx, item.id);
    if(!runner) return;
    const prev = prevStates.get(item.id);
    if(isPageEntry){
      runner.readyStartAt = now + readyIndex * 180;
      readyIndex++;
    } else if(!prev || prev.state !== "ready"){
      runner.readyStartAt = now;
    } else {
      runner.readyStartAt = now - 2000;
    }
    providerRunners.set(item.id, runner);
  });

  startProviderLoop();
}

function replaySingleProvider(providerId){
  if(isReducedMotion()) return;
  const r = providerRunners.get(providerId);
  if(!r || r.state !== "ready") return;
  r.readyStartAt = performance.now();
  r.size();
  startProviderLoop();
}

function handleCopyConfirmed(providerId, requestId){
  if(page !== 2 || !providerId || !requestId || openedId !== providerId) return;
  const pending = latestCopyReqByProvider.get(providerId);
  if(!pending || pending.requestId !== requestId) return;
  const item = state.providers.find(function(p){ return p.id === providerId; });
  if(!item || !isExpandableState(item.state) || !item.setupCommand || item.setupCommand !== pending.command) return;
  latestCopyReqByProvider.delete(providerId);
  const buttons = Array.from(document.querySelectorAll('button[data-act="copySetup"]'));
  const target = buttons.find(function(node){ return node.dataset.provider === providerId; });
  if(!target) return;
  target.innerHTML = ico("check", 13) + esc(state.strings.copiedCommand);
  const prevTimer = copyTimers.get(providerId);
  if(prevTimer) clearTimeout(prevTimer);
  copyTimers.set(providerId, setTimeout(function(){
    copyTimers.delete(providerId);
    if(target.isConnected) target.innerHTML = ico("copy", 14) + esc(state.strings.copyCommand);
  }, 2000));
}

function handleEscape(){
  const now = performance.now();
  if(now - lastEscapeAt < 80) return;
  lastEscapeAt = now;
  if($("manual")){
    hideGuide(true);
    return;
  }
  if(page === 2 && openedId){
    openedId = null;
    latestCopyReqByProvider.clear();
    renderProviders(false);
    return;
  }
  post("close");
}

function showGuide(providerId){
  hideGuide(false);
  const item = state.providers.find(function(p){ return p.id === providerId; });
  if(!item || !isExpandableState(item.state)) return;
  activeGuide = { providerId: item.id, state: item.state };
  const s = state.strings;
  const sym = providerSymbol(item.icon);
  let title = "";
  let steps = [];
  if(item.state === "not_logged_in"){
    title = s.guideLoginTitleTemplate.replace("__NAME__", item.name);
    steps = [s.guideLoginStep1, s.guideLoginStep2Template.replace("__NAME__", item.name), s.guideLoginStep3];
  } else if(item.state === "version_too_old"){
    title = s.guideUpgradeTitleTemplate.replace("__NAME__", item.name);
    steps = [s.guideUpgradeStep1, s.guideUpgradeStep2Template.replace("__NAME__", item.name), s.guideUpgradeStep3];
  } else {
    title = s.guideInstallTitleTemplate.replace("__NAME__", item.name);
    const usesNpm = Boolean(item.setupCommand && item.setupCommand.indexOf("npm ") === 0);
    steps = [
      usesNpm ? s.guideInstallStep1Npm : s.guideInstallStep1Plain,
      s.guideInstallStep2Template.replace("__NAME__", item.name),
      s.guideInstallStep3
    ];
  }
  const layer = document.createElement("div");
  layer.className = "guide";
  layer.id = "manual";
  layer.innerHTML =
    '<div role="dialog" aria-modal="true" aria-labelledby="gl" class="sheet">' +
      '<h3 id="gl">' + ico(sym, 20) + esc(title) + '</h3>' +
      '<ol>' + steps.map(function(v){ return '<li>' + esc(v) + '</li>'; }).join("") + '</ol>' +
      btn("hideGuide", esc(s.guideGotIt), "primary") +
    '</div>';
  app.appendChild(layer);
  const closeButton = layer.querySelector("button");
  if(closeButton) closeButton.focus({ preventScroll: true });
  layer.addEventListener("click", function(ev){ if(ev.target === layer) hideGuide(true); });
  layer.addEventListener("keydown", function(ev){ if(ev.key === "Tab") ev.preventDefault(); });
}

function hideGuide(restoreFocus){
  activeGuide = null;
  const layer = $("manual");
  if(layer) layer.remove();
  if(restoreFocus){
    const trigger = document.querySelector('[data-act="openGuide"]');
    if(trigger) trigger.focus({ preventScroll: true });
  }
}

function renderChrome(){
  const s = state.strings;
  if(page === 0){
    head.innerHTML = '<span class="vers">' + esc(state.version) + '</span><div class="head-actions">' + btn("skip", esc(s.skipDemo)) + closeBtnHtml() + '</div>';
    // Icon-only replay button (accessible via aria-label/title); omitted when reduced motion is active.
    const step1Left = isReducedMotion()
      ? ""
      : btn("replay", ico("restart", 15), "icon-btn", 'aria-label="' + esc(s.replay) + '" title="' + esc(s.replay) + '"');
    foot.innerHTML = step1Left + dots() + '<span class="number">01 / 03</span>';
  } else if(page === 1){
    const playbar = isReducedMotion()
      ? ""
      : '<div class="playbar">' +
          btn("replay", ico("restart", 15), "", 'id="replay" title="' + esc(s.replay) + '" aria-label="' + esc(s.replay) + '"') +
          btn("toggle", esc(s.pause), "", 'id="toggle"') +
        '</div>';
    head.innerHTML = brandHtml() + '<div class="head-actions">' + playbar + closeBtnHtml() + '</div>';
    foot.innerHTML = btn("back", ico("back", 15) + esc(s.back)) + dots() + primaryBtn("next", s.next);
  } else if(state.mode === "connect"){
    head.innerHTML = brandHtml() + '<div class="head-actions">' + btn("later", esc(s.backToNewSession)) + '</div>';
    foot.innerHTML = "";
  } else {
    head.innerHTML = brandHtml() + '<div class="head-actions">' + btn("later", esc(s.later)) + closeBtnHtml() + '</div>';
    foot.innerHTML = btn("back", ico("back", 15) + esc(s.back)) + dots() + '<span class="number">03 / 03</span>';
  }
}

function navigate(p, keyboard){
  const old = page;
  const sunBox = old === 0 && p > 0 ? cv.getBoundingClientRect() : null;
  stopEclipseLoop();
  stopProviderLoop();
  clearCopyTimers();
  latestCopyReqByProvider.clear();
  hideGuide(false);
  playing = false;
  hiddenPause = false;
  page = Math.max(0, Math.min(2, p));
  app.classList.remove("paused");
  app.dataset.page = String(page);
  post("step", { step: page });
  renderChrome();
  lastProviderStructureKey = "";
  area.innerHTML = page === 0 ? welcome() : page === 1 ? movie() : providersSectionHtml();

  if(page === 0) cinematic();
  else if(page === 1){
    chapter = -1;
    logId = "";
    startDemo(isReducedMotion() ? 6100 : 0, !isReducedMotion());
  } else {
    renderProviders(true);
  }

  if(sunBox && !isReducedMotion() && head.animate){
    const logo = head.querySelector(".brand svg");
    const box = logo ? logo.getBoundingClientRect() : null;
    if(box && box.width){
      const x = sunBox.left + sunBox.width * .5 - box.left - box.width * .5;
      const y = sunBox.top + sunBox.height * .423 - box.top - box.height * .5;
      const sc = sunBox.width * .375 / box.width;
      logo.animate(
        [{ transform: "translate(" + x + "px," + y + "px) scale(" + sc + ")", opacity: 0 }, { offset: .15, opacity: .86 }, { transform: "none", opacity: 1 }],
        { duration: 570, easing: "cubic-bezier(.27,.75,.27,1)" }
      );
      if(area.firstElementChild){
        area.firstElementChild.animate([{ opacity: 0 }, { offset: .25, opacity: 0 }, { opacity: 1 }], { duration: 430, easing: "ease-out" });
      }
    }
  }

  if(keyboard){
    const target = page === 1
      ? ($("toggle") || $("ch0"))
      : page === 2
        ? (foot.querySelector("button") || head.querySelector("button"))
        : area.querySelector("button");
    if(target) target.focus({ preventScroll: true });
  }
}

function applyState(next){
  const prevLocale = state.locale;
  const prevVersion = state.version;
  const prevMode = state.mode;
  const prevReduced = isReducedMotion();
  state = next;
  syncEnvironmentAttrs();
  const nextReduced = isReducedMotion();

  if(state.mode === "connect" && page !== 2){
    navigate(2, false);
    return;
  }

  if(prevLocale !== state.locale || prevVersion !== state.version || prevMode !== state.mode){
    renderChrome();
    if(page === 0){
      area.innerHTML = welcome();
    } else if(page === 1){
      const wasPlaying = playing;
      const curElapsed = elapsed;
      area.innerHTML = movie();
      chapter = -1;
      logId = "";
      startDemo(curElapsed, wasPlaying && !nextReduced);
    } else if(page === 2){
      area.innerHTML = providersSectionHtml();
      lastProviderStructureKey = "";
      renderProviders(false);
      if(prevLocale !== state.locale && activeGuide){
        showGuide(activeGuide.providerId);
      }
    }
  } else if(page === 2){
    renderProviders(false);
  }

  if(prevReduced !== nextReduced){
    if(page === 0){
      renderChrome();
      cinematic();
    } else if(page === 1){
      renderChrome();
      if(nextReduced){ pauseDemo(); show(elapsed, true); }
      else controls();
    } else if(page === 2){
      renderProviders(false);
    }
  }
}

document.querySelector("main").addEventListener("click", function(e){
  const b = e.target && e.target.closest ? e.target.closest("button[data-act]") : null;
  if(!b || b.disabled) return;
  const a = b.dataset.act;
  const k = e.detail === 0;
  if(a === "next") navigate(page + 1, k);
  else if(a === "skip") navigate(2, k);
  else if(a === "back") navigate(page - 1, k);
  else if(a === "begin"){ if(state.hasReady) post("complete"); }
  else if(a === "later") post("later");
  else if(a === "close") post("close");
  else if(a === "recheck"){
    hideNoticeLocally = false;
    post("recheck");
  }
  else if(a === "recheckProvider"){
    const pid = b.dataset.provider;
    if(pid){
      hideNoticeLocally = false;
      post("recheckProvider", { provider: pid });
    }
  }
  else if(a === "providerSetup"){
    const pid = b.dataset.provider;
    const setup = pid ? setupFor(pid) : null;
    if(e.isTrusted && page === 2 && setup && b.dataset.action === setup.action){
      post("providerSetup", { provider: pid, action: b.dataset.action });
    }
  }
  else if(a === "agySetup"){
    if(e.isTrusted && page === 2 && state.agySetup && b.dataset.action === state.agySetup.action){
      post("agySetup", { action: b.dataset.action });
    }
  }
  else if(a === "toggleRow"){
    const pid = b.dataset.provider;
    if(pid){
      openedId = openedId === pid ? null : pid;
      latestCopyReqByProvider.clear();
      hideNoticeLocally = true;
      renderProviders(false);
      if(k){
        const btnAfter = document.querySelector('button[data-act="toggleRow"][data-provider="' + pid + '"]');
        if(btnAfter) btnAfter.focus({ preventScroll: true });
      }
    }
  }
  else if(a === "openGuide"){
    const pid = b.dataset.provider;
    if(pid) showGuide(pid);
  }
  else if(a === "hideGuide"){
    hideGuide(true);
  }
  else if(a === "copySetup"){
    const pid = b.dataset.provider;
    const item = pid ? state.providers.find(function(p){ return p.id === pid; }) : null;
    if(pid && item && item.setupCommand){
      copySeq++;
      const requestId = "c" + copySeq;
      latestCopyReqByProvider.set(pid, { requestId: requestId, command: item.setupCommand });
      // R2-1: Wait for native clipboard confirmation ("copyCopied") before showing copied state.
      post("copySetup", { provider: pid, requestId: requestId });
    }
  }
  else if(a === "replayRow"){
    const pid = b.dataset.provider;
    if(pid) replaySingleProvider(pid);
  }
  else if(a === "replay"){
    if(isReducedMotion()) return;
    if(page === 0) cinematic();
    else startDemo(0, true);
  }
  else if(a === "toggle"){
    if(isReducedMotion()) return;
    if(playing) pauseDemo();
    else startDemo(elapsed >= end ? 0 : elapsed, true);
  }
  else if(a && a.indexOf("part") === 0){
    const i = Number(a.slice(-1));
    if(isReducedMotion()) startDemo(starts[i + 1] - 100, false);
    else startDemo(starts[i], true);
  }
});

window.addEventListener("keydown", function(e){
  if(e.key !== "Escape" || e.repeat) return;
  e.preventDefault();
  handleEscape();
});

document.addEventListener("visibilitychange", function(){
  if(page === 0){
    if(document.hidden) stopEclipseLoop();
    else if(!isReducedMotion()) cinematic(true);
    return;
  }
  if(page !== 1) return;
  if(document.hidden && playing){ hiddenPause = true; pauseDemo(); }
  else if(!document.hidden && hiddenPause){ hiddenPause = false; startDemo(elapsed, true); }
});

window.addEventListener("pagehide", function(){
  stopEclipseLoop();
  stopProviderLoop();
});

window.addEventListener("resize", function(){
  if(page === 2){
    providerRunners.forEach(function(r){ r.size(); });
    startProviderLoop();
  }
});

if(typeof ResizeObserver === "function"){
  const ro = new ResizeObserver(function(){
    if(page === 2){
      providerRunners.forEach(function(r){ r.size(); });
      startProviderLoop();
    }
  });
  ro.observe(app);
}

if(mediaReduce && typeof mediaReduce.addEventListener === "function"){
  mediaReduce.addEventListener("change", function(){
    syncEnvironmentAttrs();
    if(page === 0){
      renderChrome();
      cinematic();
    } else if(page === 1){
      renderChrome();
      if(isReducedMotion()){ pauseDemo(); show(elapsed, true); }
      else controls();
    } else if(page === 2){
      renderProviders(false);
    }
  });
}

window.addEventListener("message", function(event){
  if(typeof event.data !== "string") return;
  let msg;
  try{ msg = JSON.parse(event.data); }catch(_e){ return; }
  if(!msg || msg.nonce !== NONCE) return;
  if(msg.type === "state" && msg.payload) applyState(msg.payload);
  else if(msg.type === "escape") handleEscape();
  else if(msg.type === "copyCopied") handleCopyConfirmed(msg.provider, msg.requestId);
});

syncEnvironmentAttrs();
navigate(state.initialStep === 2 ? 2 : state.initialStep === 1 ? 1 : 0, false);
post("ready");
})();
</script>
</body>
</html>`;
}
